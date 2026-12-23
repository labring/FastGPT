import { sql, type ExpressionBuilder, type UpdateObject } from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { DbError } from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  OceanBaseRepositoryBase,
  parseOceanBaseTinyIntBoolean,
  sqlBitmaskClear,
  sqlBitmaskHasAny,
  sqlBitmaskOr
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateTeamSubscriptionWriteSchema,
  DEFAULT_TEAM_SUBSCRIPTION_PAGE_LIMIT,
  MAX_TEAM_SUBSCRIPTION_PAGE_LIMIT,
  TeamSubscriptionCandidateReadSchema,
  TeamSubscriptionExpiredTrackReadSchema,
  TeamSubscriptionExpireSoonReadSchema,
  TeamSubscriptionFreeExpireReadSchema,
  TeamSubscriptionReadPreferenceSchema,
  TeamSubscriptionReadSchema,
  TeamSubscriptionRetentionFieldSchema,
  TeamSubscriptionRetentionReadSchema,
  TeamSubscriptionSortDirectionSchema,
  TeamSubscriptionStandardLevelSchema,
  TeamSubscriptionTypeSchema,
  UpdateTeamSubscriptionWriteSchema,
  type CreateTeamSubscriptionWriteInput,
  type TeamSubscriptionCandidateDTO,
  type TeamSubscriptionDTO,
  type TeamSubscriptionExpiredTrackDTO,
  type TeamSubscriptionExpireSoonDTO,
  type TeamSubscriptionFreeExpireDTO,
  type TeamSubscriptionReadPreference,
  type TeamSubscriptionRepository,
  type TeamSubscriptionRetentionField,
  type TeamSubscriptionSortDirection,
  type TeamSubscriptionStandardLevel,
  type TeamSubscriptionType,
  type UpdateTeamSubscriptionWriteInput
} from '../repo.type';
import {
  TeamSubscriptionTableName,
  type TeamSubscriptionDatabase,
  type TeamSubscriptionOceanBaseRow
} from './table';

const TeamIdAggregateRowSchema = z.object({ _id: EntityIdSchema });
const FiniteDeltaSchema = z.number().finite();

/** 订阅完整 DTO 显式投影列（排除仅用于唯一约束的内部哨兵列 `standard_sub_level`）。 */
const TEAM_SUBSCRIPTION_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'type',
  'start_time',
  'expired_time',
  'current_mode',
  'next_mode',
  'current_sub_level',
  'next_sub_level',
  'max_team_member',
  'max_app',
  'max_dataset',
  'requests_per_minute',
  'chat_history_store_duration',
  'max_dataset_size',
  'website_sync_per_dataset',
  'app_registration_count',
  'audit_log_store_duration',
  'ticket_response_time',
  'custom_domain',
  'max_upload_file_size',
  'max_upload_file_count',
  'can_hide_share_brand_override',
  'enable_sandbox',
  'total_points',
  'surplus_points',
  'current_extra_dataset_size',
  'explicit_null_mask'
] as const;

type TeamSubscriptionSelectedRow = Pick<
  TeamSubscriptionOceanBaseRow,
  (typeof TEAM_SUBSCRIPTION_SELECT_COLUMNS)[number]
>;

const STANDARD_SUB_LEVEL_UNIQUE_KEY = 'fg_tsub_team_std_level';
const EXPIRED_DELETE_BATCH_SIZE = 500;
const MAX_EARLIEST_DEDUCT_RETRIES = 16;

/** 与 OceanBase `ORDER BY expired_time ASC, _id ASC`（NULLS FIRST）保持完全等价的候选比较器。 */
const compareEarliestPointCandidate = (
  left: { _id: string; expired_time: Date | null },
  right: { _id: string; expired_time: Date | null }
): number => {
  if (left.expired_time === null && right.expired_time !== null) return -1;
  if (left.expired_time !== null && right.expired_time === null) return 1;
  if (left.expired_time !== null && right.expired_time !== null) {
    const timeDiff = left.expired_time.getTime() - right.expired_time.getTime();
    if (timeDiff !== 0) return timeDiff;
  }
  return compareOceanBaseUtf8(left._id, right._id);
};

const NULL_MASK_BITS = {
  startTime: 1 << 0,
  expiredTime: 1 << 1,
  maxTeamMember: 1 << 2,
  maxApp: 1 << 3,
  maxDataset: 1 << 4,
  requestsPerMinute: 1 << 5,
  chatHistoryStoreDuration: 1 << 6,
  maxDatasetSize: 1 << 7,
  websiteSyncPerDataset: 1 << 8,
  appRegistrationCount: 1 << 9,
  auditLogStoreDuration: 1 << 10,
  ticketResponseTime: 1 << 11,
  customDomain: 1 << 12,
  maxUploadFileSize: 1 << 13,
  maxUploadFileCount: 1 << 14,
  totalPoints: 1 << 15,
  surplusPoints: 1 << 16
} as const;

const mapMaskedDate = (value: Date | null, mask: number, bit: number): Date | null | undefined => {
  if (value !== null) {
    return value;
  }
  return (mask & bit) !== 0 ? null : undefined;
};

const mapMaskedNumber = (
  value: number | null,
  mask: number,
  bit: number
): number | null | undefined => {
  if (value !== null) {
    return value;
  }
  return (mask & bit) !== 0 ? null : undefined;
};

const trackNullableUpdate = <T>(
  value: T | null | undefined,
  bit: number,
  assign: (dbValue: T | null) => void,
  state: { setMask: number; clearMask: number }
): void => {
  if (value === undefined) {
    return;
  }
  if (value === null) {
    assign(null);
    state.setMask |= bit;
  } else {
    assign(value);
    state.clearMask |= bit;
  }
};

type TeamSubscriptionUpdateObject = UpdateObject<
  TeamSubscriptionDatabase,
  typeof TeamSubscriptionTableName
>;

const buildOceanBaseUpdatePayload = (
  parsed: z.output<typeof UpdateTeamSubscriptionWriteSchema>
): TeamSubscriptionUpdateObject | null => {
  const update: TeamSubscriptionUpdateObject = {};
  const maskState = { setMask: 0, clearMask: 0 };

  trackNullableUpdate(
    parsed.startTime,
    NULL_MASK_BITS.startTime,
    (v) => {
      update.start_time = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.expiredTime,
    NULL_MASK_BITS.expiredTime,
    (v) => {
      update.expired_time = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.maxTeamMember,
    NULL_MASK_BITS.maxTeamMember,
    (v) => {
      update.max_team_member = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.maxApp,
    NULL_MASK_BITS.maxApp,
    (v) => {
      update.max_app = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.maxDataset,
    NULL_MASK_BITS.maxDataset,
    (v) => {
      update.max_dataset = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.requestsPerMinute,
    NULL_MASK_BITS.requestsPerMinute,
    (v) => {
      update.requests_per_minute = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.chatHistoryStoreDuration,
    NULL_MASK_BITS.chatHistoryStoreDuration,
    (v) => {
      update.chat_history_store_duration = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.maxDatasetSize,
    NULL_MASK_BITS.maxDatasetSize,
    (v) => {
      update.max_dataset_size = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.websiteSyncPerDataset,
    NULL_MASK_BITS.websiteSyncPerDataset,
    (v) => {
      update.website_sync_per_dataset = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.appRegistrationCount,
    NULL_MASK_BITS.appRegistrationCount,
    (v) => {
      update.app_registration_count = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.auditLogStoreDuration,
    NULL_MASK_BITS.auditLogStoreDuration,
    (v) => {
      update.audit_log_store_duration = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.ticketResponseTime,
    NULL_MASK_BITS.ticketResponseTime,
    (v) => {
      update.ticket_response_time = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.customDomain,
    NULL_MASK_BITS.customDomain,
    (v) => {
      update.custom_domain = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.maxUploadFileSize,
    NULL_MASK_BITS.maxUploadFileSize,
    (v) => {
      update.max_upload_file_size = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.maxUploadFileCount,
    NULL_MASK_BITS.maxUploadFileCount,
    (v) => {
      update.max_upload_file_count = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.totalPoints,
    NULL_MASK_BITS.totalPoints,
    (v) => {
      update.total_points = v;
    },
    maskState
  );
  trackNullableUpdate(
    parsed.surplusPoints,
    NULL_MASK_BITS.surplusPoints,
    (v) => {
      update.surplus_points = v;
    },
    maskState
  );

  if (parsed.currentMode !== undefined) {
    update.current_mode = parsed.currentMode;
  }
  if (parsed.nextMode !== undefined) {
    update.next_mode = parsed.nextMode;
  }
  if (parsed.currentSubLevel !== undefined) {
    update.current_sub_level = parsed.currentSubLevel;
    update.standard_sub_level = sql<
      string | null
    >`CASE WHEN ${sql.ref('type')} = ${SubTypeEnum.standard} THEN ${parsed.currentSubLevel} ELSE NULL END`;
  }
  if (parsed.nextSubLevel !== undefined) {
    update.next_sub_level = parsed.nextSubLevel;
  }
  if (parsed.canHideShareBrandOverride !== undefined) {
    update.can_hide_share_brand_override = parsed.canHideShareBrandOverride;
  }
  if (parsed.enableSandbox !== undefined) {
    update.enable_sandbox = parsed.enableSandbox;
  }
  if (parsed.currentExtraDatasetSize !== undefined) {
    update.current_extra_dataset_size = parsed.currentExtraDatasetSize;
  }

  if (Object.keys(update).length === 0) {
    return null;
  }

  if (maskState.setMask !== 0 && maskState.clearMask === 0) {
    update.explicit_null_mask = sqlBitmaskOr('explicit_null_mask', maskState.setMask);
  } else if (maskState.clearMask !== 0 && maskState.setMask === 0) {
    update.explicit_null_mask = sqlBitmaskClear('explicit_null_mask', maskState.clearMask);
  } else if (maskState.setMask !== 0 || maskState.clearMask !== 0) {
    update.explicit_null_mask = sql<number>`((COALESCE(${sql.ref('explicit_null_mask')}, 0) | ${maskState.setMask}) & ~CAST(${maskState.clearMask} AS UNSIGNED))`;
  }

  return update;
};

/** TeamSubscription 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTeamSubscriptionRepository
  extends OceanBaseRepositoryBase<
    TeamSubscriptionDatabase,
    typeof TeamSubscriptionTableName,
    typeof TeamSubscriptionReadSchema
  >
  implements TeamSubscriptionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamSubscriptionTableName,
      readSchema: TeamSubscriptionReadSchema,
      runtime
    });
  }

  private mapFullRow(row: TeamSubscriptionSelectedRow) {
    const mask = Number(row.explicit_null_mask ?? 0);
    return {
      _id: row._id,
      teamId: row.team_id,
      type: row.type,
      startTime: mapMaskedDate(row.start_time, mask, NULL_MASK_BITS.startTime),
      expiredTime: mapMaskedDate(row.expired_time, mask, NULL_MASK_BITS.expiredTime),
      currentMode: row.current_mode,
      nextMode: row.next_mode,
      currentSubLevel: row.current_sub_level,
      nextSubLevel: row.next_sub_level,
      maxTeamMember: mapMaskedNumber(row.max_team_member, mask, NULL_MASK_BITS.maxTeamMember),
      maxApp: mapMaskedNumber(row.max_app, mask, NULL_MASK_BITS.maxApp),
      maxDataset: mapMaskedNumber(row.max_dataset, mask, NULL_MASK_BITS.maxDataset),
      requestsPerMinute: mapMaskedNumber(
        row.requests_per_minute,
        mask,
        NULL_MASK_BITS.requestsPerMinute
      ),
      chatHistoryStoreDuration: mapMaskedNumber(
        row.chat_history_store_duration,
        mask,
        NULL_MASK_BITS.chatHistoryStoreDuration
      ),
      maxDatasetSize: mapMaskedNumber(row.max_dataset_size, mask, NULL_MASK_BITS.maxDatasetSize),
      websiteSyncPerDataset: mapMaskedNumber(
        row.website_sync_per_dataset,
        mask,
        NULL_MASK_BITS.websiteSyncPerDataset
      ),
      appRegistrationCount: mapMaskedNumber(
        row.app_registration_count,
        mask,
        NULL_MASK_BITS.appRegistrationCount
      ),
      auditLogStoreDuration: mapMaskedNumber(
        row.audit_log_store_duration,
        mask,
        NULL_MASK_BITS.auditLogStoreDuration
      ),
      ticketResponseTime: mapMaskedNumber(
        row.ticket_response_time,
        mask,
        NULL_MASK_BITS.ticketResponseTime
      ),
      customDomain: mapMaskedNumber(row.custom_domain, mask, NULL_MASK_BITS.customDomain),
      maxUploadFileSize: mapMaskedNumber(
        row.max_upload_file_size,
        mask,
        NULL_MASK_BITS.maxUploadFileSize
      ),
      maxUploadFileCount: mapMaskedNumber(
        row.max_upload_file_count,
        mask,
        NULL_MASK_BITS.maxUploadFileCount
      ),
      canHideShareBrandOverride: parseOceanBaseTinyIntBoolean(row.can_hide_share_brand_override),
      enableSandbox: parseOceanBaseTinyIntBoolean(row.enable_sandbox),
      totalPoints: mapMaskedNumber(row.total_points, mask, NULL_MASK_BITS.totalPoints),
      surplusPoints: mapMaskedNumber(row.surplus_points, mask, NULL_MASK_BITS.surplusPoints),
      currentExtraDatasetSize: row.current_extra_dataset_size
    };
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamSubscriptionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select(TEAM_SUBSCRIPTION_SELECT_COLUMNS)
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapFullRow(row) : undefined);
  }

  async findByTeamAndStandardLevel({
    teamId,
    level,
    excludeId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    level: TeamSubscriptionStandardLevel;
    excludeId?: string;
  } & DbReadOptions): Promise<TeamSubscriptionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validLevel = TeamSubscriptionStandardLevelSchema.parse(level);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }
    const normalizedExcludeId = excludeId !== undefined ? this.tryNormalizeId(excludeId) : null;

    let query = executor
      .selectFrom(TeamSubscriptionTableName)
      .select(TEAM_SUBSCRIPTION_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', SubTypeEnum.standard)
      .where('current_sub_level', '=', validLevel);

    if (normalizedExcludeId !== null) {
      query = query.where('_id', '!=', normalizedExcludeId);
    }

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapFullRow(row) : undefined);
  }

  async listByTeam({
    teamId,
    type,
    activeAfter,
    sortByExpiredTime,
    readPreference,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type?: TeamSubscriptionType;
    activeAfter?: Date;
    sortByExpiredTime?: TeamSubscriptionSortDirection;
    readPreference?: TeamSubscriptionReadPreference;
  } & DbReadOptions): Promise<TeamSubscriptionDTO[]> {
    const baseExecutor = this.readDb({ tx, useReadReplica });
    const validType = type !== undefined ? TeamSubscriptionTypeSchema.parse(type) : undefined;
    const validActiveAfter =
      activeAfter !== undefined ? PersistedDateSchema.parse(activeAfter) : undefined;
    const validSort =
      sortByExpiredTime !== undefined
        ? TeamSubscriptionSortDirectionSchema.parse(sortByExpiredTime)
        : undefined;
    const validReadPreference =
      readPreference !== undefined
        ? TeamSubscriptionReadPreferenceSchema.parse(readPreference)
        : undefined;
    // 无事务时显式 readPreference 优先于 useReadReplica；携带 tx 时固定走事务主连接。
    const executor =
      tx === undefined && validReadPreference !== undefined
        ? this.readDb({
            useReadReplica:
              validReadPreference !== 'primary' && validReadPreference !== 'primaryPreferred'
          })
        : baseExecutor;

    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const buildFilter = (
      eb: ExpressionBuilder<TeamSubscriptionDatabase, typeof TeamSubscriptionTableName>
    ) => {
      const conditions = [eb('team_id', '=', normalizedTeamId)];
      if (validType !== undefined) {
        conditions.push(eb('type', '=', validType));
      }
      if (validActiveAfter !== undefined) {
        conditions.push(
          eb('expired_time', 'is not', null),
          eb('expired_time', '>', validActiveAfter)
        );
      }
      return eb.and(conditions);
    };

    const rows =
      validSort !== undefined
        ? await executor
            .selectFrom(TeamSubscriptionTableName)
            .select(TEAM_SUBSCRIPTION_SELECT_COLUMNS)
            .where(buildFilter)
            .orderBy('expired_time', validSort)
            .orderBy('_id', validSort === 'asc' ? 'asc' : 'desc')
            .execute()
        : await executor
            .selectFrom(TeamSubscriptionTableName)
            .select(TEAM_SUBSCRIPTION_SELECT_COLUMNS)
            .where(buildFilter)
            .execute();

    return rows.map((row) => this.parseRow(this.mapFullRow(row)));
  }

  async hasPaidSubscription({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where((eb) =>
        eb.or([
          eb('type', '!=', SubTypeEnum.standard),
          eb.and([
            eb('type', '=', SubTypeEnum.standard),
            eb.or([
              eb('current_sub_level', 'is', null),
              eb('current_sub_level', '!=', StandardSubLevelEnum.free)
            ])
          ])
        ])
      )
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async findAdminPage({
    teamId,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: TeamSubscriptionDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    let normalizedTeamId: string | undefined;
    if (teamId !== undefined) {
      const candidate = this.tryNormalizeId(teamId);
      if (candidate === null) {
        return { total: 0, list: [] };
      }
      normalizedTeamId = candidate;
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_SUBSCRIPTION_PAGE_LIMIT,
      maxLimit: MAX_TEAM_SUBSCRIPTION_PAGE_LIMIT
    });

    const buildFilteredQuery = () => {
      let query = executor.selectFrom(TeamSubscriptionTableName);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      return query;
    };

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildFilteredQuery()
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        buildFilteredQuery()
          .select(TEAM_SUBSCRIPTION_SELECT_COLUMNS)
          .orderBy('start_time', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(rows.map((row) => this.mapFullRow(row)))
    };
  }

  async listExpiredForTrack({
    before,
    standardLevels,
    tx,
    useReadReplica
  }: {
    before: Date;
    standardLevels: readonly TeamSubscriptionStandardLevel[];
  } & DbReadOptions): Promise<TeamSubscriptionExpiredTrackDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validBefore = PersistedDateSchema.parse(before);
    const uniqueLevels = Array.from(
      new Set(z.array(TeamSubscriptionStandardLevelSchema).parse(standardLevels))
    );

    const rows = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select([
        '_id',
        'team_id',
        'type',
        'start_time',
        'expired_time',
        'total_points',
        'surplus_points',
        'explicit_null_mask'
      ])
      .where('expired_time', 'is not', null)
      .where('expired_time', '<=', validBefore)
      .where((eb) =>
        uniqueLevels.length > 0
          ? eb.or([
              eb('type', '=', SubTypeEnum.extraPoints),
              eb.and([
                eb('type', '=', SubTypeEnum.standard),
                eb('current_sub_level', 'in', uniqueLevels)
              ])
            ])
          : eb('type', '=', SubTypeEnum.extraPoints)
      )
      .execute();

    return this.parseList(
      rows.map((row) => {
        const mask = Number(row.explicit_null_mask ?? 0);
        return {
          _id: row._id,
          teamId: row.team_id,
          type: row.type,
          startTime: mapMaskedDate(row.start_time, mask, NULL_MASK_BITS.startTime),
          expiredTime: row.expired_time,
          totalPoints: mapMaskedNumber(row.total_points, mask, NULL_MASK_BITS.totalPoints),
          surplusPoints: mapMaskedNumber(row.surplus_points, mask, NULL_MASK_BITS.surplusPoints)
        };
      }),
      TeamSubscriptionExpiredTrackReadSchema
    );
  }

  async listExpiredNonFreeStandardPlans({
    before,
    tx,
    useReadReplica
  }: { before: Date } & DbReadOptions): Promise<TeamSubscriptionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validBefore = PersistedDateSchema.parse(before);

    const rows = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select(TEAM_SUBSCRIPTION_SELECT_COLUMNS)
      .where('type', '=', SubTypeEnum.standard)
      .where((eb) =>
        eb.or([
          eb('current_sub_level', 'is', null),
          eb('current_sub_level', '!=', StandardSubLevelEnum.free)
        ])
      )
      .where('expired_time', 'is not', null)
      .where('expired_time', '<=', validBefore)
      .execute();

    return this.parseList(rows.map((row) => this.mapFullRow(row)));
  }

  async listStandardPlanCandidates({
    teamIds,
    durationField,
    tx,
    useReadReplica
  }: {
    teamIds: readonly string[];
    durationField?: TeamSubscriptionRetentionField;
  } & DbReadOptions): Promise<TeamSubscriptionCandidateDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validField = TeamSubscriptionRetentionFieldSchema.optional().parse(durationField);
    const uniqueTeamIds = toUniqueEntityIds(teamIds);
    if (uniqueTeamIds.length === 0) {
      return [];
    }

    const parsedRows: TeamSubscriptionCandidateDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueTeamIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      if (validField === 'auditLogStoreDuration' || validField === 'chatHistoryStoreDuration') {
        const durationColumn =
          validField === 'auditLogStoreDuration'
            ? 'audit_log_store_duration'
            : 'chat_history_store_duration';
        const rows = await executor
          .selectFrom(TeamSubscriptionTableName)
          .select([
            '_id',
            'team_id',
            'type',
            'current_sub_level',
            'start_time',
            'expired_time',
            'explicit_null_mask',
            sql<number | null>`${sql.ref(durationColumn)}`.as('duration')
          ])
          .where('team_id', 'in', chunk)
          .where('type', '=', SubTypeEnum.standard)
          .orderBy('_id', 'desc')
          .execute();

        for (const row of rows) {
          const mask = Number(row.explicit_null_mask ?? 0);
          const candidate = this.parseRow(
            {
              _id: row._id,
              teamId: row.team_id,
              type: row.type,
              currentSubLevel: row.current_sub_level,
              startTime: mapMaskedDate(row.start_time, mask, NULL_MASK_BITS.startTime),
              expiredTime: mapMaskedDate(row.expired_time, mask, NULL_MASK_BITS.expiredTime),
              duration: row.duration
            },
            TeamSubscriptionRetentionReadSchema
          );
          const { _id, teamId, type, ...fields } = candidate;
          parsedRows.push({ _id, teamId, type, ...omitUndefinedFields(fields) });
        }
      } else {
        const rows = await executor
          .selectFrom(TeamSubscriptionTableName)
          .select([
            '_id',
            'team_id',
            'type',
            'current_sub_level',
            'start_time',
            'expired_time',
            'explicit_null_mask'
          ])
          .where('team_id', 'in', chunk)
          .where('type', '=', SubTypeEnum.standard)
          .execute();

        for (const row of rows) {
          const mask = Number(row.explicit_null_mask ?? 0);
          const candidate = this.parseRow(
            {
              _id: row._id,
              teamId: row.team_id,
              type: row.type,
              currentSubLevel: row.current_sub_level,
              startTime: mapMaskedDate(row.start_time, mask, NULL_MASK_BITS.startTime),
              expiredTime: mapMaskedDate(row.expired_time, mask, NULL_MASK_BITS.expiredTime)
            },
            TeamSubscriptionCandidateReadSchema
          );
          const { _id, teamId, type, ...fields } = candidate;
          parsedRows.push({ _id, teamId, type, ...omitUndefinedFields(fields) });
        }
      }
    }

    return parsedRows;
  }

  async listExpiringSoon({
    startTime,
    endTime,
    tx,
    useReadReplica
  }: {
    startTime: Date;
    endTime: Date;
  } & DbReadOptions): Promise<TeamSubscriptionExpireSoonDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validStart = PersistedDateSchema.parse(startTime);
    const validEnd = PersistedDateSchema.parse(endTime);

    const rows = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select([
        '_id',
        'team_id',
        'type',
        'current_sub_level',
        'current_extra_dataset_size',
        'total_points',
        'surplus_points',
        'expired_time',
        'explicit_null_mask'
      ])
      .where('expired_time', 'is not', null)
      .where('expired_time', '>=', validStart)
      .where('expired_time', '<=', validEnd)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('type', '=', SubTypeEnum.standard),
            eb.or([
              eb('current_sub_level', 'is', null),
              eb('current_sub_level', '!=', StandardSubLevelEnum.free)
            ])
          ]),
          eb('type', 'in', [SubTypeEnum.extraDatasetSize, SubTypeEnum.extraPoints])
        ])
      )
      .execute();

    return this.parseList(
      rows.map((row) => {
        const mask = Number(row.explicit_null_mask ?? 0);
        return {
          _id: row._id,
          teamId: row.team_id,
          type: row.type,
          currentSubLevel: row.current_sub_level,
          currentExtraDatasetSize: row.current_extra_dataset_size,
          totalPoints: mapMaskedNumber(row.total_points, mask, NULL_MASK_BITS.totalPoints),
          surplusPoints: mapMaskedNumber(row.surplus_points, mask, NULL_MASK_BITS.surplusPoints),
          expiredTime: row.expired_time
        };
      }),
      TeamSubscriptionExpireSoonReadSchema
    );
  }

  async listFreePlansExpiringBetween({
    minExpiredTime,
    maxExpiredTime,
    tx,
    useReadReplica
  }: {
    minExpiredTime: Date;
    maxExpiredTime: Date;
  } & DbReadOptions): Promise<TeamSubscriptionFreeExpireDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validMin = PersistedDateSchema.parse(minExpiredTime);
    const validMax = PersistedDateSchema.parse(maxExpiredTime);

    const rows = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select(['_id', 'team_id', 'expired_time'])
      .where('type', '=', SubTypeEnum.standard)
      .where('current_sub_level', '=', StandardSubLevelEnum.free)
      .where('expired_time', 'is not', null)
      .where('expired_time', '>=', validMin)
      .where('expired_time', '<=', validMax)
      .execute();

    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        teamId: row.team_id,
        expiredTime: row.expired_time
      })),
      TeamSubscriptionFreeExpireReadSchema
    );
  }

  async listTeamIdsWithMultipleActivePlans({
    activeAfter,
    tx,
    useReadReplica
  }: { activeAfter: Date } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validActiveAfter = PersistedDateSchema.parse(activeAfter);

    const rows = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select('team_id')
      .where('expired_time', 'is not', null)
      .where('expired_time', '>', validActiveAfter)
      .groupBy('team_id')
      .having((eb) => eb.fn.countAll(), '>=', 2)
      .execute();

    return this.parseList(
      rows.map((row) => ({ _id: row.team_id })),
      TeamIdAggregateRowSchema
    ).map((row) => row._id);
  }

  async create({
    data,
    tx
  }: { data: CreateTeamSubscriptionWriteInput } & DbWriteOptions): Promise<TeamSubscriptionDTO> {
    const executor = this.db(tx);
    const parsed = CreateTeamSubscriptionWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const startTime = parsed.startTime === undefined ? new Date() : parsed.startTime;
    const standardSubLevel =
      parsed.type === SubTypeEnum.standard ? (parsed.currentSubLevel ?? '') : null;

    let explicitNullMask = 0;
    if (parsed.startTime === null) {
      explicitNullMask |= NULL_MASK_BITS.startTime;
    }
    if (parsed.maxTeamMember === null) {
      explicitNullMask |= NULL_MASK_BITS.maxTeamMember;
    }
    if (parsed.maxApp === null) {
      explicitNullMask |= NULL_MASK_BITS.maxApp;
    }
    if (parsed.maxDataset === null) {
      explicitNullMask |= NULL_MASK_BITS.maxDataset;
    }
    if (parsed.requestsPerMinute === null) {
      explicitNullMask |= NULL_MASK_BITS.requestsPerMinute;
    }
    if (parsed.chatHistoryStoreDuration === null) {
      explicitNullMask |= NULL_MASK_BITS.chatHistoryStoreDuration;
    }
    if (parsed.maxDatasetSize === null) {
      explicitNullMask |= NULL_MASK_BITS.maxDatasetSize;
    }
    if (parsed.websiteSyncPerDataset === null) {
      explicitNullMask |= NULL_MASK_BITS.websiteSyncPerDataset;
    }
    if (parsed.appRegistrationCount === null) {
      explicitNullMask |= NULL_MASK_BITS.appRegistrationCount;
    }
    if (parsed.auditLogStoreDuration === null) {
      explicitNullMask |= NULL_MASK_BITS.auditLogStoreDuration;
    }
    if (parsed.ticketResponseTime === null) {
      explicitNullMask |= NULL_MASK_BITS.ticketResponseTime;
    }
    if (parsed.customDomain === null) {
      explicitNullMask |= NULL_MASK_BITS.customDomain;
    }
    if (parsed.maxUploadFileSize === null) {
      explicitNullMask |= NULL_MASK_BITS.maxUploadFileSize;
    }
    if (parsed.maxUploadFileCount === null) {
      explicitNullMask |= NULL_MASK_BITS.maxUploadFileCount;
    }

    const row: TeamSubscriptionOceanBaseRow = {
      _id: id,
      team_id: parsed.teamId,
      type: parsed.type,
      start_time: startTime,
      expired_time: parsed.expiredTime,
      current_mode: parsed.currentMode ?? null,
      next_mode: parsed.nextMode ?? null,
      current_sub_level: parsed.currentSubLevel ?? null,
      next_sub_level: parsed.nextSubLevel ?? null,
      standard_sub_level: standardSubLevel,
      max_team_member: parsed.maxTeamMember ?? null,
      max_app: parsed.maxApp ?? null,
      max_dataset: parsed.maxDataset ?? null,
      requests_per_minute: parsed.requestsPerMinute ?? null,
      chat_history_store_duration: parsed.chatHistoryStoreDuration ?? null,
      max_dataset_size: parsed.maxDatasetSize ?? null,
      website_sync_per_dataset: parsed.websiteSyncPerDataset ?? null,
      app_registration_count: parsed.appRegistrationCount ?? null,
      audit_log_store_duration: parsed.auditLogStoreDuration ?? null,
      ticket_response_time: parsed.ticketResponseTime ?? null,
      custom_domain: parsed.customDomain ?? null,
      max_upload_file_size: parsed.maxUploadFileSize ?? null,
      max_upload_file_count: parsed.maxUploadFileCount ?? null,
      can_hide_share_brand_override: parsed.canHideShareBrandOverride ?? null,
      enable_sandbox: parsed.enableSandbox ?? null,
      total_points: parsed.totalPoints ?? null,
      surplus_points: parsed.surplusPoints ?? null,
      current_extra_dataset_size: parsed.currentExtraDatasetSize ?? null,
      explicit_null_mask: explicitNullMask
    };

    await this.withUniqueConflict(
      () => executor.insertInto(TeamSubscriptionTableName).values(row).executeTakeFirst(),
      { constraint: STANDARD_SUB_LEVEL_UNIQUE_KEY }
    );

    return this.parseRow(this.mapFullRow(row));
  }

  async updateById({
    id,
    data,
    tx
  }: {
    id: string;
    data: UpdateTeamSubscriptionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = UpdateTeamSubscriptionWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const update = buildOceanBaseUpdatePayload(parsed);
    if (update === null) {
      return false;
    }

    const res = await this.withUniqueConflict(
      () =>
        executor
          .updateTable(TeamSubscriptionTableName)
          .set(update)
          .where('_id', '=', normalizedId)
          .executeTakeFirst(),
      { constraint: STANDARD_SUB_LEVEL_UNIQUE_KEY }
    );

    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async resetExpiredFreePlanById({
    id,
    expectedExpiredTime,
    grantPoints,
    data,
    tx
  }: {
    id: string;
    expectedExpiredTime: Date;
    grantPoints: number;
    data: UpdateTeamSubscriptionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const { surplusPoints: _ignoredSurplusPoints, ...restData } =
      UpdateTeamSubscriptionWriteSchema.parse(data);
    const validExpected = PersistedDateSchema.parse(expectedExpiredTime);
    const validGrantPoints = FiniteDeltaSchema.parse(grantPoints);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const update: TeamSubscriptionUpdateObject = buildOceanBaseUpdatePayload(restData) ?? {};
    update.surplus_points = sql`CASE WHEN COALESCE(${sql.ref('surplus_points')}, 0) < 0 THEN ${sql.ref('surplus_points')} + ${validGrantPoints} ELSE ${validGrantPoints} END`;
    update.explicit_null_mask = update.explicit_null_mask
      ? sql`(${update.explicit_null_mask}) & ~${NULL_MASK_BITS.surplusPoints}`
      : sqlBitmaskClear('explicit_null_mask', NULL_MASK_BITS.surplusPoints);

    const res = await this.withUniqueConflict(
      () =>
        executor
          .updateTable(TeamSubscriptionTableName)
          .set(update)
          .where('_id', '=', normalizedId)
          .where('type', '=', SubTypeEnum.standard)
          .where('current_sub_level', '=', StandardSubLevelEnum.free)
          .where('expired_time', '=', validExpected)
          .executeTakeFirst(),
      {
        constraint: STANDARD_SUB_LEVEL_UNIQUE_KEY
      }
    );

    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async updateFirstStandardPlanByTeam({
    teamId,
    data,
    tx
  }: {
    teamId: string;
    data: UpdateTeamSubscriptionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = UpdateTeamSubscriptionWriteSchema.parse(data);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const update = buildOceanBaseUpdatePayload(parsed);
    if (update === null) {
      return false;
    }

    const res = await this.withUniqueConflict(
      () =>
        executor
          .updateTable(TeamSubscriptionTableName)
          .set(update)
          .where('team_id', '=', normalizedTeamId)
          .where('type', '=', SubTypeEnum.standard)
          .orderBy('_id', 'asc')
          .limit(1)
          .executeTakeFirst(),
      { constraint: STANDARD_SUB_LEVEL_UNIQUE_KEY }
    );

    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async incrementEarliestAvailablePoints({
    teamId,
    standardPlanIds,
    delta,
    tx
  }: {
    teamId: string;
    standardPlanIds: readonly string[];
    delta: number;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDelta = FiniteDeltaSchema.parse(delta);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const validStandardIds = toUniqueEntityIds(standardPlanIds);

    const maxIdsPerQuery = Math.min(
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
      Math.max(1, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 32)
    );

    if (validStandardIds.length <= maxIdsPerQuery) {
      let query = executor
        .updateTable(TeamSubscriptionTableName)
        .set({
          surplus_points: sql`${sql.ref('surplus_points')} + ${validDelta}`,
          explicit_null_mask: sqlBitmaskClear('explicit_null_mask', NULL_MASK_BITS.surplusPoints)
        })
        .where('team_id', '=', normalizedTeamId)
        .where('surplus_points', 'is not', null)
        .where('surplus_points', '>=', 0);

      if (validStandardIds.length === 0) {
        query = query.where('type', '=', SubTypeEnum.extraPoints);
      } else {
        query = query.where((eb) =>
          eb.or([
            eb('type', '=', SubTypeEnum.extraPoints),
            eb.and([eb('type', '=', SubTypeEnum.standard), eb('_id', 'in', validStandardIds)])
          ])
        );
      }

      const res = await query
        .orderBy('expired_time', 'asc')
        .orderBy('_id', 'asc')
        .limit(1)
        .executeTakeFirst();

      return Number(res?.numUpdatedRows ?? 0n) > 0;
    }

    // 大集合 ID 超过单条语句参数预算：按预算分片选出全局最早候选，再仅对单行做原子 CAS 扣减，严禁每片各自扣减。
    const idChunks = chunkOceanBaseByParamBudget({
      items: validStandardIds,
      estimateParams: () => 1,
      maxParams: maxIdsPerQuery
    });

    for (let attempt = 0; attempt < MAX_EARLIEST_DEDUCT_RETRIES; attempt += 1) {
      let winner = await executor
        .selectFrom(TeamSubscriptionTableName)
        .select(['_id', 'expired_time'])
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', SubTypeEnum.extraPoints)
        .where('surplus_points', 'is not', null)
        .where('surplus_points', '>=', 0)
        .orderBy('expired_time', 'asc')
        .orderBy('_id', 'asc')
        .limit(1)
        .executeTakeFirst();

      for (const chunk of idChunks) {
        const candidate = await executor
          .selectFrom(TeamSubscriptionTableName)
          .select(['_id', 'expired_time'])
          .where('team_id', '=', normalizedTeamId)
          .where('type', '=', SubTypeEnum.standard)
          .where('_id', 'in', chunk)
          .where('surplus_points', 'is not', null)
          .where('surplus_points', '>=', 0)
          .orderBy('expired_time', 'asc')
          .orderBy('_id', 'asc')
          .limit(1)
          .executeTakeFirst();
        if (
          candidate !== undefined &&
          (winner === undefined || compareEarliestPointCandidate(candidate, winner) < 0)
        ) {
          winner = candidate;
        }
      }

      if (winner === undefined) {
        return false;
      }

      const res = await executor
        .updateTable(TeamSubscriptionTableName)
        .set({
          surplus_points: sql`${sql.ref('surplus_points')} + ${validDelta}`,
          explicit_null_mask: sqlBitmaskClear('explicit_null_mask', NULL_MASK_BITS.surplusPoints)
        })
        .where('_id', '=', winner._id)
        .where('team_id', '=', normalizedTeamId)
        .where('surplus_points', 'is not', null)
        .where('surplus_points', '>=', 0)
        .executeTakeFirst();

      if (Number(res?.numUpdatedRows ?? 0n) > 0) {
        return true;
      }
    }

    throw new DbError({
      code: 'DB_OPERATION_FAILED',
      message: `Exceeded retry budget (${MAX_EARLIEST_DEDUCT_RETRIES}) updating earliest available points in "${this.tableName}" (teamId=${normalizedTeamId})`
    });
  }

  async incrementStandardPlanPoints({
    teamId,
    id,
    delta,
    tx
  }: {
    teamId: string;
    id: string;
    delta: number;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const validDelta = FiniteDeltaSchema.parse(delta);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamSubscriptionTableName)
      .set({
        surplus_points: sql`COALESCE(${sql.ref('surplus_points')}, 0) + ${validDelta}`,
        explicit_null_mask: sqlBitmaskClear('explicit_null_mask', NULL_MASK_BITS.surplusPoints)
      })
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', SubTypeEnum.standard)
      .where('_id', '=', normalizedId)
      // 对齐 Mongo 原生 `$inc`：缺字段按 0 累加，显式 null 拒绝修改并抛 TypeMismatch（code 14）。
      .where((eb) =>
        eb.not(
          eb.and([
            eb('surplus_points', 'is', null),
            sqlBitmaskHasAny('explicit_null_mask', NULL_MASK_BITS.surplusPoints)
          ])
        )
      )
      .executeTakeFirst();

    if (Number(res?.numUpdatedRows ?? 0n) > 0) {
      return true;
    }

    const explicitNullRow = await executor
      .selectFrom(TeamSubscriptionTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', SubTypeEnum.standard)
      .where('_id', '=', normalizedId)
      .where('surplus_points', 'is', null)
      .where(sqlBitmaskHasAny('explicit_null_mask', NULL_MASK_BITS.surplusPoints))
      .limit(1)
      .executeTakeFirst();
    if (explicitNullRow !== undefined) {
      throw new DbError({
        code: 'DB_OPERATION_FAILED',
        message: `Cannot apply increment to explicit null surplusPoints in "${this.tableName}" (id=${normalizedId})`,
        cause: { code: 14 }
      });
    }

    return false;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(TeamSubscriptionTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res?.numDeletedRows ?? 0n);
  }

  async deleteByTeamAndStandardLevel({
    teamId,
    level,
    tx
  }: {
    teamId: string;
    level: TeamSubscriptionStandardLevel;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validLevel = TeamSubscriptionStandardLevelSchema.parse(level);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(TeamSubscriptionTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', SubTypeEnum.standard)
      .where('current_sub_level', '=', validLevel)
      .limit(1)
      .executeTakeFirst();

    return Number(res?.numDeletedRows ?? 0n);
  }

  async deleteExpiredByTypes({
    types,
    before,
    tx
  }: {
    types: readonly TeamSubscriptionType[];
    before: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validBefore = PersistedDateSchema.parse(before);
    const uniqueTypes = Array.from(new Set(z.array(TeamSubscriptionTypeSchema).parse(types)));
    if (uniqueTypes.length === 0) {
      return 0;
    }

    // 按到期时间与主键限量分批删除，避免后台定时清理积压时单条 DELETE 无界锁表。
    let totalDeleted = 0;
    for (const type of uniqueTypes) {
      while (true) {
        const res = await executor
          .deleteFrom(TeamSubscriptionTableName)
          .where('type', '=', type)
          .where('expired_time', 'is not', null)
          .where('expired_time', '<=', validBefore)
          .orderBy('expired_time', 'asc')
          .orderBy('_id', 'asc')
          .limit(EXPIRED_DELETE_BATCH_SIZE)
          .executeTakeFirst();
        const deleted = Number(res?.numDeletedRows ?? 0n);
        totalDeleted += deleted;
        if (deleted < EXPIRED_DELETE_BATCH_SIZE) {
          break;
        }
      }
    }

    return totalDeleted;
  }

  async deleteExpiredStandardByLevels({
    levels,
    before,
    tx
  }: {
    levels: readonly TeamSubscriptionStandardLevel[];
    before: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validBefore = PersistedDateSchema.parse(before);
    const uniqueLevels = Array.from(
      new Set(z.array(TeamSubscriptionStandardLevelSchema).parse(levels))
    );
    if (uniqueLevels.length === 0) {
      return 0;
    }

    // 按到期时间与主键限量分批删除，避免后台定时清理积压时单条 DELETE 无界锁表。
    let totalDeleted = 0;
    while (true) {
      const res = await executor
        .deleteFrom(TeamSubscriptionTableName)
        .where('type', '=', SubTypeEnum.standard)
        .where('expired_time', 'is not', null)
        .where('expired_time', '<=', validBefore)
        .where('current_sub_level', 'in', uniqueLevels)
        .orderBy('expired_time', 'asc')
        .orderBy('_id', 'asc')
        .limit(EXPIRED_DELETE_BATCH_SIZE)
        .executeTakeFirst();
      const deleted = Number(res?.numDeletedRows ?? 0n);
      totalDeleted += deleted;
      if (deleted < EXPIRED_DELETE_BATCH_SIZE) {
        break;
      }
    }

    return totalDeleted;
  }
}
