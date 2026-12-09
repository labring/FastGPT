import { Types, type FilterQuery } from 'mongoose';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import {
  AdminAuditEventEnum,
  TeamSystemAuditEventList
} from '@fastgpt/global/support/user/audit/constants';
import {
  isCollectionAuditResource,
  type AuditResourceType
} from '@fastgpt/global/support/user/audit/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  applyKeysetCursor,
  buildEqOrInFilter,
  MAX_MONGO_INSERT_CHUNK_SIZE
} from '../../../mongo/query';
import { clampQueryLimit, dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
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
  type TeamAuditRepository,
  type TeamAuditScope
} from '../repo.type';
import {
  teamAuditMongoCollection,
  type TeamAuditMongoDoc,
  type TeamAuditMongoResourceDoc
} from './schema';

const TeamAuditArchiveCursorFromDocSchema = z
  .object({
    _id: EntityIdSchema,
    timestamp: PersistedDateSchema
  })
  .transform((doc) => ({
    timestamp: doc.timestamp,
    id: doc._id
  }));

const TEAM_AUDIT_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  scope: 1,
  timestamp: 1,
  event: 1,
  resources: 1,
  metadata: 1
} as const;

const ADMIN_AUDIT_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  scope: 1,
  timestamp: 1,
  event: 1,
  resources: 1,
  metadata: 1
} as const;

const ADMIN_AUDIT_EVENT_VALUES: readonly AdminAuditEventEnum[] = Object.values(AdminAuditEventEnum);
const ADMIN_AUDIT_EVENT_SET = new Set<string>(ADMIN_AUDIT_EVENT_VALUES);
const TEAM_SYSTEM_AUDIT_EVENT_SET = new Set<string>(TeamSystemAuditEventList);

const isBsonObjectId = (value: unknown): value is { toHexString: () => string } =>
  value instanceof Types.ObjectId ||
  (typeof value === 'object' &&
    value !== null &&
    '_bsontype' in value &&
    value._bsontype === 'ObjectId' &&
    'toHexString' in value &&
    typeof value.toHexString === 'function');

const isPlainObject = (value: unknown): value is object => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 归档导出前将嵌套 BSON ObjectId 归一化为 24 位小写 hex 字符串，保留历史原始键名与字段值且不泄露驱动类型。 */
const normalizeMongoArchiveValue = (value: unknown): unknown => {
  if (isBsonObjectId(value)) {
    return value.toHexString();
  }
  if (Array.isArray(value)) {
    return value.map(normalizeMongoArchiveValue);
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entryValue]) => [
        key,
        normalizeMongoArchiveValue(entryValue)
      ])
    );
  }
  return value;
};

type ValidatedCreateTeamAuditInput = z.output<typeof CreateTeamAuditWriteSchema>;

type TeamAuditInsertDoc = {
  _id: ReturnType<MongoRepositoryBase['oid']>;
  teamId: ReturnType<MongoRepositoryBase['oid']>;
  tmbId?: ReturnType<MongoRepositoryBase['oid']>;
  scope?: TeamAuditScope;
  timestamp: Date;
  event: string;
  resources?: TeamAuditMongoResourceDoc[];
  metadata?: Record<string, unknown>;
};

/** TeamAudit 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，路由至 `log` 数据源）。 */
export class MongoTeamAuditRepository
  extends MongoRepositoryBase<TeamAuditMongoDoc, typeof TeamAuditReadSchema>
  implements TeamAuditRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamAuditMongoCollection,
      readSchema: TeamAuditReadSchema,
      runtime
    });
  }

  private mapResourcesForWrite(
    resources: readonly AuditResourceType[]
  ): TeamAuditMongoResourceDoc[] {
    return resources.map((item) => {
      if (!isCollectionAuditResource(item)) {
        return item;
      }
      const { datasetId, parentId, ...rest } = item;
      return {
        ...rest,
        ...(datasetId !== undefined ? { datasetId: this.oid(datasetId) } : {}),
        ...(parentId !== undefined ? { parentId: this.oid(parentId) } : {})
      };
    });
  }

  private buildInsertDoc(parsed: ValidatedCreateTeamAuditInput): TeamAuditInsertDoc {
    const id = parsed._id ?? createEntityId();
    return {
      _id: this.oid(id),
      teamId: this.oid(parsed.teamId),
      ...(parsed.scope === 'system'
        ? { scope: parsed.scope }
        : {
            tmbId: this.oid(parsed.tmbId),
            ...(parsed.scope !== undefined ? { scope: parsed.scope } : {})
          }),
      timestamp: parsed.timestamp ?? new Date(),
      event: parsed.event,
      ...(parsed.resources !== undefined
        ? { resources: this.mapResourcesForWrite(parsed.resources) }
        : {}),
      ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {})
    };
  }

  private buildTeamFilter({
    teamId,
    dateStart,
    dateEnd,
    tmbIds,
    events
  }: TeamAuditFilterParams): FilterQuery<TeamAuditMongoDoc> | null {
    const validDateStart = PersistedDateSchema.parse(dateStart);
    const validDateEnd = PersistedDateSchema.parse(dateEnd);
    if (validDateStart.getTime() > validDateEnd.getTime()) {
      return null;
    }

    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }

    const dedupedAllowedEvents =
      events !== undefined
        ? dedupeNonEmptyStrings(events).filter((event) => !ADMIN_AUDIT_EVENT_SET.has(event))
        : undefined;
    if (dedupedAllowedEvents !== undefined && dedupedAllowedEvents.length === 0) {
      return null;
    }

    const eventFilter =
      dedupedAllowedEvents !== undefined
        ? buildEqOrInFilter(dedupedAllowedEvents)
        : { $nin: [...ADMIN_AUDIT_EVENT_VALUES] };

    if (tmbIds !== undefined) {
      const validTmbOids = this.validUniqueOids(tmbIds);
      if (validTmbOids.length === 0) {
        return null;
      }
      return {
        teamId: teamOid,
        timestamp: { $gte: validDateStart, $lte: validDateEnd },
        event: eventFilter,
        tmbId: buildEqOrInFilter(validTmbOids)
      };
    }

    const allowedSystemEvents =
      dedupedAllowedEvents !== undefined
        ? dedupedAllowedEvents.filter((event) => TEAM_SYSTEM_AUDIT_EVENT_SET.has(event))
        : [...TeamSystemAuditEventList];

    if (allowedSystemEvents.length === 0) {
      return {
        teamId: teamOid,
        timestamp: { $gte: validDateStart, $lte: validDateEnd },
        event: eventFilter,
        tmbId: { $exists: true, $ne: null }
      };
    }

    return {
      teamId: teamOid,
      timestamp: { $gte: validDateStart, $lte: validDateEnd },
      event: eventFilter,
      $or: [
        { tmbId: { $exists: true, $ne: null } },
        { scope: 'system', event: buildEqOrInFilter(allowedSystemEvents) }
      ]
    };
  }

  async create({
    data,
    tx
  }: {
    data: CreateTeamAuditWriteInput;
    tx?: DbSession;
  }): Promise<TeamAuditDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTeamAuditWriteSchema.parse(data);
    return this.createOne({
      doc: this.buildInsertDoc(parsed),
      txOpts
    });
  }

  async insertMany({
    items,
    tx
  }: {
    items: readonly CreateTeamAuditWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return;
    }

    const docs = items.map((item) => this.buildInsertDoc(CreateTeamAuditWriteSchema.parse(item)));
    for (const chunk of this.chunkBatch(docs)) {
      await this.withUniqueConflict(() =>
        this.model.insertMany(chunk, {
          ...txOpts,
          ordered: true
        })
      );
    }
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }
    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }

  private buildAdminFilter({
    dateStart,
    dateEnd,
    tmbIds,
    events
  }: AdminAuditFilterParams): FilterQuery<TeamAuditMongoDoc> | null {
    const validDateStart =
      dateStart !== undefined ? PersistedDateSchema.parse(dateStart) : undefined;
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

    const validTmbOids = tmbIds !== undefined ? this.validUniqueOids(tmbIds) : undefined;
    if (validTmbOids !== undefined && validTmbOids.length === 0) {
      return null;
    }

    const timestampFilter =
      validDateStart !== undefined || validDateEnd !== undefined
        ? {
            ...(validDateStart !== undefined ? { $gte: validDateStart } : {}),
            ...(validDateEnd !== undefined ? { $lte: validDateEnd } : {})
          }
        : undefined;

    return {
      ...(timestampFilter !== undefined ? { timestamp: timestampFilter } : {}),
      tmbId:
        validTmbOids !== undefined ? buildEqOrInFilter(validTmbOids) : { $exists: true, $ne: null },
      event: buildEqOrInFilter(validEvents)
    };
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildAdminFilter({ dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const hasDateFilter = dateStart !== undefined || dateEnd !== undefined;
    return this.findOffsetPage({
      filter,
      projection: ADMIN_AUDIT_PROJECTION,
      // 未按时间范围过滤时保持 {_id: -1} 以命中 event_1__id_-1 索引；带时间范围时按 timestamp 倒序对齐团队审计。
      sort: hasDateFilter ? { timestamp: -1, _id: -1 } : { _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_TEAM_AUDIT_PAGE_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_PAGE_LIMIT,
      ...(hasDateFilter ? { allowDiskUse: true } : {}),
      readSchema: AdminAuditLogReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildAdminFilter({ dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return 0;
    }

    return this.model.countDocuments(filter, readOpts);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildAdminFilter({ dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT
    });

    const docs = await this.model
      .find(filter, { _id: 1 }, { ...readOpts, sort: { timestamp: -1, _id: -1 }, limit: safeLimit })
      .allowDiskUse(true)
      .lean();

    return docs.map((doc) => EntityIdSchema.parse(doc._id));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (ids.length > MAX_TEAM_AUDIT_IDS_BATCH_LIMIT) {
      throw new RangeError(
        `findAdminLogsByIds ids length ${ids.length} exceeds limit ${MAX_TEAM_AUDIT_IDS_BATCH_LIMIT}`
      );
    }

    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          _id: buildEqOrInFilter(uniqueIds.map((id) => this.oid(id))),
          tmbId: { $exists: true, $ne: null },
          event: { $in: [...ADMIN_AUDIT_EVENT_VALUES] }
        },
        ADMIN_AUDIT_PROJECTION,
        readOpts
      )
      .lean();

    const parsed = docs.map((doc) => AdminAuditLogReadSchema.parse(doc));
    const byId = new Map(parsed.map((item) => [item._id, item]));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildTeamFilter({ teamId, dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    return this.findOffsetPage({
      filter,
      projection: TEAM_AUDIT_PROJECTION,
      sort: { timestamp: -1, _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_TEAM_AUDIT_PAGE_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_PAGE_LIMIT,
      allowDiskUse: true,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildTeamFilter({ teamId, dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return 0;
    }

    return this.model.countDocuments(filter, readOpts);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildTeamFilter({ teamId, dateStart, dateEnd, tmbIds, events });
    if (filter === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_EXPORT_ID_LIMIT
    });

    const docs = await this.model
      .find(filter, { _id: 1 }, { ...readOpts, sort: { timestamp: -1, _id: -1 }, limit: safeLimit })
      .allowDiskUse(true)
      .lean();

    return docs.map((doc) => EntityIdSchema.parse(doc._id));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (ids.length > MAX_TEAM_AUDIT_IDS_BATCH_LIMIT) {
      throw new RangeError(
        `findTeamLogsByIds ids length ${ids.length} exceeds limit ${MAX_TEAM_AUDIT_IDS_BATCH_LIMIT}`
      );
    }

    const teamOid = this.tryOid(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (teamOid === null || uniqueIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(uniqueIds.map((id) => this.oid(id))),
          event: { $nin: [...ADMIN_AUDIT_EVENT_VALUES] }
        },
        TEAM_AUDIT_PROJECTION,
        readOpts
      )
      .lean();

    const parsed = this.parseList(docs);
    const byId = new Map(parsed.map((item) => [item._id, item]));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoffDate);

    // 使用聚合 $group 替代 distinct()，避免候选 teamId 集合突破 16MB BSON 上限；投影仅保留 teamId 以利于走 timestamp_1_teamId_1 覆盖索引。
    const rows = await this.model
      .aggregate<{
        _id: unknown;
      }>(
        [
          { $match: { timestamp: { $lte: validCutoff } } },
          { $project: { _id: 0, teamId: 1 } },
          { $group: { _id: '$teamId' } }
        ],
        readOpts
      )
      .exec();

    return toUniqueEntityIds(
      rows.map((row) => (row._id !== null && row._id !== undefined ? String(row._id) : undefined))
    );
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoffDate);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const found = await this.model
      .exists({ teamId: teamOid, timestamp: { $lt: validCutoff } })
      .setOptions(readOpts);
    return found !== null;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoffDate);
    const validCursor =
      cursor !== undefined ? TeamAuditArchiveCursorSchema.parse(cursor) : undefined;
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return { items: [] };
    }

    if (validCursor !== undefined && validCursor.timestamp.getTime() >= validCutoff.getTime()) {
      return { items: [] };
    }

    const baseFilter: FilterQuery<TeamAuditMongoDoc> = {
      teamId: teamOid,
      timestamp: { $lt: validCutoff }
    };

    const filter =
      validCursor === undefined
        ? baseFilter
        : applyKeysetCursor({
            filter: baseFilter,
            cursor: {
              id: validCursor.id,
              sortField: 'timestamp',
              sortValue: validCursor.timestamp
            },
            direction: 'asc'
          });

    return this.findKeysetPage({
      filter,
      projection: TEAM_AUDIT_PROJECTION,
      sort: { timestamp: 1, _id: 1 },
      limit,
      defaultLimit: DEFAULT_TEAM_AUDIT_ARCHIVE_LIMIT,
      maxLimit: MAX_TEAM_AUDIT_ARCHIVE_LIMIT,
      cursorSchema: TeamAuditArchiveCursorFromDocSchema,
      transformRaw: (doc) => ({
        ...doc,
        ...('resources' in doc && doc.resources !== undefined
          ? { resources: normalizeMongoArchiveValue(doc.resources) }
          : {}),
        ...('metadata' in doc && doc.metadata !== undefined
          ? { metadata: normalizeMongoArchiveValue(doc.metadata) }
          : {})
      }),
      readSchema: TeamAuditArchiveReadSchema,
      readOpts
    });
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const validOids = this.validUniqueOids(ids);
    if (teamOid === null || validOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: validOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid
      })
    });
  }
}
