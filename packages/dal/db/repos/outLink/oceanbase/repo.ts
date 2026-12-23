import { sql, type RawBuilder, type Selectable, type SqlBool } from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  WechatConnectionErrorSchema,
  type WechatConnectionErrorType
} from '@fastgpt/global/support/outLink/type';
import { DbUniqueConflictError } from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  isOceanBasePlainObject,
  minimizeOceanBasePlainObjectForCreate,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  parseOceanBaseUtcDate,
  sqlBinaryEq,
  sqlBinaryNotEquals,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseNullableJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  ConfirmWechatBindingWriteSchema,
  CreateOutLinkWriteSchema,
  OUT_LINK_DEFAULT_MAX_USAGE_POINTS,
  OUT_LINK_DEFAULT_QPM,
  OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT,
  OutLinkActiveWechatReadSchema,
  OutLinkNameReadSchema,
  OutLinkOwnerTransferCandidateReadSchema,
  OutLinkPlaygroundConfigReadSchema,
  OutLinkPublicShareMetaReadSchema,
  OutLinkPublishSourceRefReadSchema,
  OutLinkReadSchema,
  OutLinkShareIdReadSchema,
  OutLinkTypeCountReadSchema,
  OutLinkWechatBindingSchema,
  UpdateMcpOutLinkWriteSchema,
  UpdateOutLinkWriteSchema,
  UpsertPlaygroundOutLinkWriteSchema,
  type ConfirmWechatBindingResult,
  type ConfirmWechatBindingWriteInput,
  type CreateOutLinkWriteInput,
  type OutLinkActiveWechatDTO,
  type OutLinkDTO,
  type OutLinkLimitWriteInput,
  type OutLinkNameDTO,
  type OutLinkOwnerTransferCandidateDTO,
  type OutLinkPlaygroundConfigDTO,
  type OutLinkPublicShareMetaDTO,
  type OutLinkPublishSourceRefDTO,
  type OutLinkRepository,
  type OutLinkShareIdDTO,
  type OutLinkTypeCountDTO,
  type OutLinkWechatBindingInput,
  type UpdateMcpOutLinkWriteInput,
  type UpdateOutLinkWriteInput,
  type UpsertPlaygroundOutLinkWriteInput
} from '../repo.type';
import { OutLinkTableName, type OutLinkDatabase, type OutLinkOceanBaseRow } from './table';

const OUT_LINK_FULL_COLUMNS = [
  '_id',
  'share_id',
  'team_id',
  'tmb_id',
  'app_id',
  'type',
  'name',
  'usage_points',
  'last_time',
  'show_running_status',
  'show_skill_references',
  'show_cite',
  'show_full_text',
  'can_download_source',
  'show_whole_response',
  'is_show_brand',
  'allow_anonymous',
  'limit_config',
  'app',
  'app_last_reported_at',
  'immediate_response',
  'default_response',
  'response_detail',
  'show_node_status',
  'show_raw_source'
] as const;

const ONLINE_WECHAT_SCAN_BATCH_SIZE = 100;

const OutLinkHookUrlReadSchema = z.object({
  limit: optionalNullToUndefined(
    z.object({
      hookUrl: optionalNullToUndefined(z.string())
    })
  )
});

const NonEmptyStringWriteSchema = z.string().min(1);
const WECOM_EMPTY_BOT_ID_KEY = 'wecom_empty';

/**
 * 提取 `app.connectionStatusMeta.lastReportedAt` 中显式写入的有效 `Date`，
 * 仅在侧列持久化真实 `Date` 写入，避免回读时将用户显式传入的 ISO 字符串误转换为 `Date`。
 */
const extractAppLastReportedAt = (app: unknown): Date | null => {
  if (!isOceanBasePlainObject(app) || !isOceanBasePlainObject(app.connectionStatusMeta)) {
    return null;
  }
  const rawLastReportedAt = app.connectionStatusMeta.lastReportedAt;
  return rawLastReportedAt instanceof Date && Number.isFinite(rawLastReportedAt.getTime())
    ? rawLastReportedAt
    : null;
};

/**
 * 解析 `app` JSON 列并按 `app_last_reported_at` 侧列无损还原 `connectionStatusMeta.lastReportedAt` 的 `Date` 类型。
 */
const parseAppColumn = (rawApp: unknown, appLastReportedAt: Date | null): unknown => {
  const parsed = parseOceanBaseJsonColumn(rawApp);
  if (
    appLastReportedAt !== null &&
    isOceanBasePlainObject(parsed) &&
    isOceanBasePlainObject(parsed.connectionStatusMeta)
  ) {
    return {
      ...parsed,
      connectionStatusMeta: {
        ...parsed.connectionStatusMeta,
        lastReportedAt: appLastReportedAt
      }
    };
  }
  return parsed;
};

const parseLimitColumn = (value: unknown): unknown => {
  const parsed = parseOceanBaseJsonColumn(value);
  if (!isPlainRecord(parsed)) {
    return parsed;
  }
  // 复用严格 UTC 日历解析器还原 JSON 序列化时间串，非法滚动日期保留原值交由 PersistedDateSchema 拦截。
  if (typeof parsed.expiredTime === 'string') {
    const parsedDate = parseOceanBaseUtcDate(parsed.expiredTime);
    if (parsedDate !== null) {
      return {
        ...parsed,
        expiredTime: parsedDate
      };
    }
  }
  return parsed;
};

const buildLimitWritePayload = (limit: OutLinkLimitWriteInput) => ({
  ...(limit.expiredTime !== undefined ? { expiredTime: limit.expiredTime } : {}),
  QPM: limit.QPM ?? OUT_LINK_DEFAULT_QPM,
  maxUsagePoints: limit.maxUsagePoints ?? OUT_LINK_DEFAULT_MAX_USAGE_POINTS,
  ...(limit.hookUrl !== undefined ? { hookUrl: limit.hookUrl } : {})
});

const extractStringField = (obj: unknown, key: string): string | null => {
  if (!isPlainRecord(obj)) {
    return null;
  }
  const value = obj[key];
  return typeof value === 'string' ? value : null;
};

const buildWecomBotIdKey = ({
  id,
  type,
  app
}: {
  id: string;
  type: string;
  app: unknown;
}): string => {
  if (type !== PublishChannelEnum.wecomWebsocket) {
    return `other:${id}`;
  }
  const botId = extractStringField(app, 'botId');
  return botId !== null ? `wecom:${botId}` : WECOM_EMPTY_BOT_ID_KEY;
};

const extractWechatHotColumns = ({ type, app }: { type: string; app: unknown }) => {
  if (type !== PublishChannelEnum.wechat || !isPlainRecord(app)) {
    return {
      wechat_is_online: 0,
      wechat_token: null,
      wechat_base_url: null,
      wechat_login_time: null,
      wechat_binding_id: null,
      wechat_qr_attempt_id: null,
      wechat_sync_buf: null
    };
  }
  return {
    wechat_is_online: extractStringField(app, 'status') === 'online' ? 1 : 0,
    wechat_token: sqlOceanBaseNullableUtf8Bin(extractStringField(app, 'token')),
    wechat_base_url: sqlOceanBaseNullableUtf8Bin(extractStringField(app, 'baseUrl')),
    wechat_login_time: sqlOceanBaseNullableUtf8Bin(extractStringField(app, 'loginTime')),
    wechat_binding_id: sqlOceanBaseNullableUtf8Bin(extractStringField(app, 'bindingId')),
    wechat_qr_attempt_id: sqlOceanBaseNullableUtf8Bin(extractStringField(app, 'qrAttemptId')),
    wechat_sync_buf: sqlOceanBaseNullableUtf8Bin(extractStringField(app, 'syncBuf'))
  };
};

const buildJsonPatchExpression = ({
  column,
  entries,
  removePaths = []
}: {
  column: 'limit_config' | 'app';
  entries: ReadonlyArray<readonly [string, unknown]>;
  removePaths?: readonly string[];
}): RawBuilder<string | null> => {
  const colRef = sql.ref(column);
  const safeBase = sql<unknown>`CASE WHEN JSON_TYPE(${colRef}) = 'OBJECT' THEN ${colRef} ELSE JSON_OBJECT() END`;

  if (entries.length === 0) {
    if (removePaths.length === 0) {
      return sql<string | null>`${colRef}`;
    }
    const removeArgs = sql.join(
      removePaths.map((p) => sql`${p}`),
      sql`, `
    );
    return sql<
      string | null
    >`CASE WHEN JSON_TYPE(${colRef}) = 'OBJECT' THEN JSON_REMOVE(${colRef}, ${removeArgs}) ELSE ${colRef} END`;
  }

  const setArgs = sql.join(
    entries.map(([jsonPath, val]) => sql`${jsonPath}, ${sqlOceanBaseJson(val)}`),
    sql`, `
  );
  const withSets = sql<unknown>`JSON_SET(${safeBase}, ${setArgs})`;

  if (removePaths.length === 0) {
    return sql<string | null>`${withSets}`;
  }

  const removeArgs = sql.join(
    removePaths.map((p) => sql`${p}`),
    sql`, `
  );
  return sql<string | null>`JSON_REMOVE(${withSets}, ${removeArgs})`;
};

const buildWechatColumnCase = (value: string | null): RawBuilder<string | null> =>
  value === null
    ? sql<string | null>`NULL`
    : sql<
        string | null
      >`CASE WHEN ${sql.ref('type')} = ${PublishChannelEnum.wechat} THEN ${sqlOceanBaseUtf8Bin(value)} ELSE NULL END`;

/** 发布渠道（`outlinks`）领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseOutLinkRepository
  extends OceanBaseRepositoryBase<
    OutLinkDatabase,
    typeof OutLinkTableName,
    typeof OutLinkReadSchema
  >
  implements OutLinkRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OutLinkTableName,
      readSchema: OutLinkReadSchema,
      runtime
    });
  }

  private mapFullRow(
    row: Pick<
      Selectable<OutLinkOceanBaseRow>,
      | '_id'
      | 'share_id'
      | 'team_id'
      | 'tmb_id'
      | 'app_id'
      | 'type'
      | 'name'
      | 'usage_points'
      | 'last_time'
      | 'show_running_status'
      | 'show_skill_references'
      | 'show_cite'
      | 'show_full_text'
      | 'can_download_source'
      | 'show_whole_response'
      | 'is_show_brand'
      | 'allow_anonymous'
      | 'limit_config'
      | 'app'
      | 'app_last_reported_at'
      | 'immediate_response'
      | 'default_response'
      | 'response_detail'
      | 'show_node_status'
      | 'show_raw_source'
    >
  ) {
    return {
      _id: row._id,
      shareId: row.share_id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      appId: row.app_id,
      type: row.type,
      name: row.name,
      usagePoints: row.usage_points,
      lastTime: row.last_time,
      showRunningStatus: parseOceanBaseTinyIntBoolean(row.show_running_status),
      showSkillReferences: parseOceanBaseTinyIntBoolean(row.show_skill_references),
      showCite: parseOceanBaseTinyIntBoolean(row.show_cite),
      showFullText: parseOceanBaseTinyIntBoolean(row.show_full_text),
      canDownloadSource: parseOceanBaseTinyIntBoolean(row.can_download_source),
      showWholeResponse: parseOceanBaseTinyIntBoolean(row.show_whole_response),
      isShowBrand: parseOceanBaseTinyIntBoolean(row.is_show_brand),
      allowAnonymous: parseOceanBaseTinyIntBoolean(row.allow_anonymous),
      limit: parseLimitColumn(row.limit_config),
      app: parseAppColumn(row.app, row.app_last_reported_at),
      immediateResponse: row.immediate_response,
      defaultResponse: row.default_response,
      responseDetail: parseOceanBaseTinyIntBoolean(row.response_detail),
      showNodeStatus: parseOceanBaseTinyIntBoolean(row.show_node_status),
      showRawSource: parseOceanBaseTinyIntBoolean(row.show_raw_source)
    };
  }

  private rethrowMappedUniqueConflict(error: unknown): never {
    if (
      this.isUniqueConflictOnKey({
        error,
        table: OutLinkTableName,
        keyNames: ['fg_outlinks_wecom_bot_hash']
      })
    ) {
      throw new DbUniqueConflictError({
        table: this.tableName,
        constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT,
        cause: error instanceof DbUniqueConflictError ? error.cause : error
      });
    }
    throw error;
  }

  private async readShareId({
    executor,
    id,
    teamId,
    type
  }: {
    executor: ReturnType<OceanBaseOutLinkRepository['db']>;
    id: string;
    teamId: string;
    type?: PublishChannelEnum;
  }): Promise<OutLinkShareIdDTO | null> {
    let query = executor
      .selectFrom(OutLinkTableName)
      .select('share_id')
      .where('_id', '=', id)
      .where('team_id', '=', teamId);
    if (type !== undefined) {
      query = query.where('type', '=', type);
    }
    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(
      row !== undefined ? { shareId: row.share_id } : undefined,
      OutLinkShareIdReadSchema
    );
  }

  private buildLimitPatch({
    expiredTime,
    QPM,
    maxUsagePoints,
    hookUrl
  }: {
    expiredTime?: Date | null;
    QPM?: number;
    maxUsagePoints?: number;
    hookUrl?: string;
  }): RawBuilder<string | null> | undefined {
    const entries: Array<[string, unknown]> = [];
    const removePaths: string[] = [];
    if (expiredTime === null) {
      removePaths.push('$.expiredTime');
    } else if (expiredTime !== undefined) {
      entries.push(['$.expiredTime', expiredTime.toISOString()]);
    }
    if (QPM !== undefined) entries.push(['$.QPM', QPM]);
    if (maxUsagePoints !== undefined) entries.push(['$.maxUsagePoints', maxUsagePoints]);
    if (hookUrl !== undefined) entries.push(['$.hookUrl', hookUrl]);

    if (entries.length === 0 && removePaths.length === 0) {
      return undefined;
    }
    return buildJsonPatchExpression({
      column: 'limit_config',
      entries,
      removePaths
    });
  }

  async findByIdInTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<OutLinkDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select(OUT_LINK_FULL_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapFullRow(row) : undefined);
  }

  async findByShareIdAndType({
    shareId,
    type,
    tx,
    useReadReplica
  }: { shareId: string; type: PublishChannelEnum } & DbReadOptions): Promise<OutLinkDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select(OUT_LINK_FULL_COLUMNS)
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', type)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapFullRow(row) : undefined);
  }

  async findPublicShareMetaByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<OutLinkPublicShareMetaDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select([
        '_id',
        'app_id',
        'can_download_source',
        'show_cite',
        'show_full_text',
        'show_running_status',
        'show_skill_references'
      ])
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', PublishChannelEnum.share)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return this.parseNullable(
      {
        _id: row._id,
        appId: row.app_id,
        canDownloadSource: parseOceanBaseTinyIntBoolean(row.can_download_source),
        showCite: parseOceanBaseTinyIntBoolean(row.show_cite),
        showFullText: parseOceanBaseTinyIntBoolean(row.show_full_text),
        showRunningStatus: parseOceanBaseTinyIntBoolean(row.show_running_status),
        showSkillReferences: parseOceanBaseTinyIntBoolean(row.show_skill_references)
      },
      OutLinkPublicShareMetaReadSchema
    );
  }

  async findHookUrlByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select(['_id', 'limit_config'])
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const parsed = this.parseNullable(
      { limit: parseLimitColumn(row.limit_config) },
      OutLinkHookUrlReadSchema
    );
    return parsed?.limit?.hookUrl ?? null;
  }

  async findPlaygroundConfig({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<OutLinkPlaygroundConfigDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select([
        '_id',
        'show_running_status',
        'show_skill_references',
        'show_cite',
        'show_full_text',
        'can_download_source',
        'show_whole_response'
      ])
      .where('app_id', '=', normalizedAppId)
      .where('type', '=', PublishChannelEnum.playground)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return this.parseNullable(
      {
        showRunningStatus: parseOceanBaseTinyIntBoolean(row.show_running_status),
        showSkillReferences: parseOceanBaseTinyIntBoolean(row.show_skill_references),
        showCite: parseOceanBaseTinyIntBoolean(row.show_cite),
        showFullText: parseOceanBaseTinyIntBoolean(row.show_full_text),
        canDownloadSource: parseOceanBaseTinyIntBoolean(row.can_download_source),
        showWholeResponse: parseOceanBaseTinyIntBoolean(row.show_whole_response)
      },
      OutLinkPlaygroundConfigReadSchema
    );
  }

  async listByAppAndType({
    appId,
    type,
    tx,
    useReadReplica
  }: {
    appId: string;
    type: PublishChannelEnum;
  } & DbReadOptions): Promise<OutLinkDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OutLinkTableName)
      .select(OUT_LINK_FULL_COLUMNS)
      .where('app_id', '=', normalizedAppId)
      .where('type', '=', type)
      .orderBy('_id', 'desc')
      .execute();

    return this.parseList(rows.map((row) => this.mapFullRow(row)));
  }

  /** 配额与渠道列表同口径，跨团队读主库，避免从库延迟导致重复占用最后一个名额。 */
  async countByAppAndType({
    appId,
    type,
    tx
  }: { appId: string; type: PublishChannelEnum } & DbWriteOptions): Promise<number> {
    const executor = this.readDb({ tx });
    const normalizedAppId = EntityIdStringSchema.parse(appId);

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('app_id', '=', normalizedAppId)
      .where('type', '=', type)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async countByTeamAppAndTypes({
    teamId,
    appId,
    types,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    types: readonly PublishChannelEnum[];
  } & DbReadOptions): Promise<OutLinkTypeCountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const uniqueTypes = Array.from(new Set(types));
    if (normalizedTeamId === null || normalizedAppId === null || uniqueTypes.length === 0) {
      return [];
    }

    const rows = await executor
      .selectFrom(OutLinkTableName)
      .select((eb) => ['type', eb.fn.countAll<string>().as('count')])
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .where('type', 'in', uniqueTypes)
      .groupBy('type')
      .execute();

    return this.parseList(
      rows.map((row) => ({ type: row.type, count: Number(row.count) })),
      OutLinkTypeCountReadSchema
    );
  }

  async countByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: { teamId: string; appIds: readonly string[] } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    let total = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      const row = await executor
        .selectFrom(OutLinkTableName)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', 'in', chunk)
        .executeTakeFirstOrThrow();
      total += Number(row.count);
    }

    return total;
  }

  async findNamesByTeamAppAndIds({
    teamId,
    appId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<OutLinkNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedAppId === null || validIds.length === 0) {
      return [];
    }

    const result: OutLinkNameDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      if (chunk.length === 0) {
        continue;
      }
      const rows = await executor
        .selectFrom(OutLinkTableName)
        .select(['_id', 'name', 'type'])
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', '=', normalizedAppId)
        .where('_id', 'in', chunk)
        .execute();

      result.push(
        ...this.parseList(
          rows.map((row) => ({ _id: row._id, name: row.name, type: row.type })),
          OutLinkNameReadSchema
        )
      );
    }

    return result;
  }

  async findPublishSourceRefsByShareIds({
    shareIds,
    tx,
    useReadReplica
  }: { shareIds: readonly string[] } & DbReadOptions): Promise<OutLinkPublishSourceRefDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueShareIds = dedupeNonEmptyStrings(shareIds);
    if (uniqueShareIds.length === 0) {
      return [];
    }

    // 迁移核验外链归属属于权威读取：逐行 Fail-Fast 解析，避免因静默跳行把跨团队冲突误判为外链已删除。
    const parsedRows: OutLinkPublishSourceRefDTO[] = [];
    for (const chunk of chunkOceanBaseByParamBudget({
      items: uniqueShareIds,
      estimateParams: () => 2
    })) {
      if (chunk.length === 0) {
        continue;
      }
      const rows = await executor
        .selectFrom(OutLinkTableName)
        .select(['_id', 'share_id', 'team_id', 'app_id', 'type'])
        .where('share_id_hash', 'in', chunk.map(hashStr))
        .where(
          sql<SqlBool>`CAST(${sql.ref('share_id')} AS BINARY) IN (${sql.join(
            chunk.map(sqlOceanBaseBinary)
          )})`
        )
        .execute();

      for (const row of rows) {
        parsedRows.push(
          this.parseRow(
            {
              _id: row._id,
              shareId: row.share_id,
              teamId: row.team_id,
              appId: row.app_id,
              type: row.type
            },
            OutLinkPublishSourceRefReadSchema
          )
        );
      }
    }

    return parsedRows;
  }

  async findOwnerTransferCandidates({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<
    OutLinkOwnerTransferCandidateDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }

    // 成员离职交接属于权威读取：仅投影 _id 与 appId 并逐行 Fail-Fast，防止遗留孤儿外链。
    const rows = await executor
      .selectFrom(OutLinkTableName)
      .select(['_id', 'app_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .execute();

    return rows.map((row) =>
      this.parseRow({ _id: row._id, appId: row.app_id }, OutLinkOwnerTransferCandidateReadSchema)
    );
  }

  async create({
    data,
    tx
  }: { data: CreateOutLinkWriteInput } & DbWriteOptions): Promise<OutLinkDTO> {
    const executor = this.db(tx);
    const parsed = CreateOutLinkWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    // 与 Mongoose Schema 默认值对齐：新建省略 limit 时持久化 { QPM: 1000, maxUsagePoints: -1 }，并按 minimize 规则剔除空对象。
    const limitPayload = buildLimitWritePayload(parsed.limit ?? {});
    const normalizedApp = minimizeOceanBasePlainObjectForCreate(parsed.app);
    const wecomBotId = buildWecomBotIdKey({ id, type: parsed.type, app: normalizedApp });
    const wechatCols = extractWechatHotColumns({ type: parsed.type, app: normalizedApp });

    try {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(OutLinkTableName)
            .values({
              _id: id,
              share_id: sqlOceanBaseUtf8Bin(parsed.shareId),
              team_id: parsed.teamId,
              tmb_id: parsed.tmbId,
              app_id: parsed.appId,
              type: sqlOceanBaseUtf8Bin(parsed.type),
              name: sqlOceanBaseUtf8Bin(parsed.name),
              usage_points: parsed.usagePoints,
              last_time: parsed.lastTime ?? null,
              show_running_status: parsed.showRunningStatus ? 1 : 0,
              show_skill_references: parsed.showSkillReferences ? 1 : 0,
              show_cite: parsed.showCite ? 1 : 0,
              show_full_text: parsed.showFullText ? 1 : 0,
              can_download_source: parsed.canDownloadSource ? 1 : 0,
              show_whole_response: parsed.showWholeResponse ? 1 : 0,
              is_show_brand: parsed.isShowBrand !== undefined ? (parsed.isShowBrand ? 1 : 0) : null,
              allow_anonymous:
                parsed.allowAnonymous !== undefined ? (parsed.allowAnonymous ? 1 : 0) : null,
              limit_config: sqlOceanBaseJson(limitPayload),
              app: sqlOceanBaseNullableJson(normalizedApp),
              app_last_reported_at: extractAppLastReportedAt(normalizedApp),
              immediate_response: sqlOceanBaseNullableUtf8Bin(parsed.immediateResponse),
              default_response: sqlOceanBaseNullableUtf8Bin(parsed.defaultResponse),
              response_detail: null,
              show_node_status: null,
              show_raw_source: null,
              wecom_bot_id: sqlOceanBaseUtf8Bin(wecomBotId),
              ...wechatCols
            })
            .execute(),
        { table: OutLinkTableName }
      );
    } catch (error) {
      this.rethrowMappedUniqueConflict(error);
    }

    return this.parseRow({
      _id: id,
      shareId: parsed.shareId,
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      appId: parsed.appId,
      type: parsed.type,
      name: parsed.name,
      usagePoints: parsed.usagePoints,
      lastTime: parsed.lastTime,
      showRunningStatus: parsed.showRunningStatus,
      showSkillReferences: parsed.showSkillReferences,
      showCite: parsed.showCite,
      showFullText: parsed.showFullText,
      canDownloadSource: parsed.canDownloadSource,
      showWholeResponse: parsed.showWholeResponse,
      isShowBrand: parsed.isShowBrand,
      allowAnonymous: parsed.allowAnonymous,
      limit: limitPayload,
      app: normalizedApp,
      immediateResponse: parsed.immediateResponse,
      defaultResponse: parsed.defaultResponse
    });
  }

  async updateById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateOutLinkWriteInput;
  } & DbWriteOptions): Promise<OutLinkShareIdDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateOutLinkWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const updateFields: Record<string, unknown> = {};
    if (parsed.name !== undefined) updateFields.name = sqlOceanBaseUtf8Bin(parsed.name);
    if (parsed.showRunningStatus !== undefined) {
      updateFields.show_running_status = parsed.showRunningStatus ? 1 : 0;
    }
    if (parsed.showSkillReferences !== undefined) {
      updateFields.show_skill_references = parsed.showSkillReferences ? 1 : 0;
    }
    if (parsed.showCite !== undefined) updateFields.show_cite = parsed.showCite ? 1 : 0;
    if (parsed.showFullText !== undefined) {
      updateFields.show_full_text = parsed.showFullText ? 1 : 0;
    }
    if (parsed.canDownloadSource !== undefined) {
      updateFields.can_download_source = parsed.canDownloadSource ? 1 : 0;
    }
    if (parsed.isShowBrand !== undefined) {
      updateFields.is_show_brand = parsed.isShowBrand ? 1 : 0;
    }
    if (parsed.allowAnonymous !== undefined) {
      updateFields.allow_anonymous = parsed.allowAnonymous ? 1 : 0;
    }

    if (parsed.app !== undefined) {
      if (parsed.app === null) {
        updateFields.app = null;
        updateFields.app_last_reported_at = null;
        updateFields.wecom_bot_id = sql<string>`CASE WHEN ${sql.ref('type')} = ${PublishChannelEnum.wecomWebsocket} THEN ${sqlOceanBaseUtf8Bin(WECOM_EMPTY_BOT_ID_KEY)} ELSE CONCAT('other:', ${sql.ref('_id')}) END`;
        updateFields.wechat_is_online = 0;
        updateFields.wechat_token = null;
        updateFields.wechat_base_url = null;
        updateFields.wechat_login_time = null;
        updateFields.wechat_binding_id = null;
        updateFields.wechat_qr_attempt_id = null;
        updateFields.wechat_sync_buf = null;
      } else {
        updateFields.app = sqlOceanBaseJson(parsed.app);
        updateFields.app_last_reported_at = extractAppLastReportedAt(parsed.app);
        const botId = extractStringField(parsed.app, 'botId');
        const wecomKey = botId !== null ? `wecom:${botId}` : WECOM_EMPTY_BOT_ID_KEY;
        updateFields.wecom_bot_id = sql<string>`CASE WHEN ${sql.ref('type')} = ${PublishChannelEnum.wecomWebsocket} THEN ${sqlOceanBaseUtf8Bin(wecomKey)} ELSE CONCAT('other:', ${sql.ref('_id')}) END`;
        updateFields.wechat_is_online =
          extractStringField(parsed.app, 'status') === 'online'
            ? sql<number>`CASE WHEN ${sql.ref('type')} = ${PublishChannelEnum.wechat} THEN 1 ELSE 0 END`
            : 0;
        updateFields.wechat_token = buildWechatColumnCase(extractStringField(parsed.app, 'token'));
        updateFields.wechat_base_url = buildWechatColumnCase(
          extractStringField(parsed.app, 'baseUrl')
        );
        updateFields.wechat_login_time = buildWechatColumnCase(
          extractStringField(parsed.app, 'loginTime')
        );
        updateFields.wechat_binding_id = buildWechatColumnCase(
          extractStringField(parsed.app, 'bindingId')
        );
        updateFields.wechat_qr_attempt_id = buildWechatColumnCase(
          extractStringField(parsed.app, 'qrAttemptId')
        );
        updateFields.wechat_sync_buf = buildWechatColumnCase(
          extractStringField(parsed.app, 'syncBuf')
        );
      }
    }

    if (parsed.limit !== undefined) {
      const limitPatch = this.buildLimitPatch(parsed.limit);
      if (limitPatch !== undefined) {
        updateFields.limit_config = limitPatch;
      }
    }

    if (Object.keys(updateFields).length === 0) {
      return this.readShareId({
        executor: writeTx.executor,
        id: normalizedId,
        teamId: normalizedTeamId
      });
    }

    return writeTx.run(async (txExecutor) => {
      try {
        const res = await this.withUniqueConflict(
          () =>
            txExecutor
              .updateTable(OutLinkTableName)
              .set(updateFields)
              .where('_id', '=', normalizedId)
              .where('team_id', '=', normalizedTeamId)
              .executeTakeFirst(),
          { table: OutLinkTableName }
        );
        if (Number(res.numUpdatedRows ?? 0n) === 0) {
          return null;
        }
      } catch (error) {
        this.rethrowMappedUniqueConflict(error);
      }

      return this.readShareId({
        executor: txExecutor,
        id: normalizedId,
        teamId: normalizedTeamId
      });
    });
  }

  async updateMcpById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateMcpOutLinkWriteInput;
  } & DbWriteOptions): Promise<OutLinkShareIdDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateMcpOutLinkWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const updateFields: Record<string, unknown> = {};
    if (parsed.name !== undefined) {
      updateFields.name = sqlOceanBaseUtf8Bin(parsed.name);
    }

    const appEntries: Array<[string, unknown]> = [];
    if (parsed.app?.toolName !== undefined) appEntries.push(['$.toolName', parsed.app.toolName]);
    if (parsed.app?.description !== undefined) {
      appEntries.push(['$.description', parsed.app.description]);
    }
    if (parsed.app?.authProxy !== undefined) appEntries.push(['$.authProxy', parsed.app.authProxy]);
    if (appEntries.length > 0) {
      updateFields.app = buildJsonPatchExpression({
        column: 'app',
        entries: appEntries
      });
    }

    if (parsed.limit !== undefined) {
      const limitPatch = this.buildLimitPatch(parsed.limit);
      if (limitPatch !== undefined) {
        updateFields.limit_config = limitPatch;
      }
    }

    if (Object.keys(updateFields).length === 0) {
      return this.readShareId({
        executor: writeTx.executor,
        id: normalizedId,
        teamId: normalizedTeamId,
        type: PublishChannelEnum.mcp
      });
    }

    return writeTx.run(async (txExecutor) => {
      const res = await this.withUniqueConflict(
        () =>
          txExecutor
            .updateTable(OutLinkTableName)
            .set(updateFields)
            .where('_id', '=', normalizedId)
            .where('team_id', '=', normalizedTeamId)
            .where('type', '=', PublishChannelEnum.mcp)
            .executeTakeFirst(),
        { table: OutLinkTableName }
      );
      if (Number(res.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      return this.readShareId({
        executor: txExecutor,
        id: normalizedId,
        teamId: normalizedTeamId,
        type: PublishChannelEnum.mcp
      });
    });
  }

  async upsertPlaygroundConfig({
    data,
    tx
  }: { data: UpsertPlaygroundOutLinkWriteInput } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertPlaygroundOutLinkWriteSchema.parse(data);

    await writeTx.run(async (executor, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(OutLinkTableName)
            .select('_id')
            .where('app_id', '=', parsed.appId)
            .where('type', '=', PublishChannelEnum.playground)
            .orderBy('_id', 'asc')
      });

      const showFields = {
        show_running_status: parsed.showRunningStatus ? 1 : 0,
        show_skill_references: parsed.showSkillReferences ? 1 : 0,
        show_cite: parsed.showCite ? 1 : 0,
        show_full_text: parsed.showFullText ? 1 : 0,
        can_download_source: parsed.canDownloadSource ? 1 : 0,
        show_whole_response: parsed.showWholeResponse ? 1 : 0
      };

      const existing = lockedRows[0];
      if (existing !== undefined) {
        await executor
          .updateTable(OutLinkTableName)
          .set(showFields)
          .where('_id', '=', existing._id)
          .executeTakeFirst();
        return;
      }

      const newId = createEntityId();
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(OutLinkTableName)
            .values({
              _id: newId,
              share_id: sqlOceanBaseUtf8Bin(`playground-${parsed.appId}`),
              team_id: parsed.teamId,
              tmb_id: parsed.tmbId,
              app_id: parsed.appId,
              type: sqlOceanBaseUtf8Bin(PublishChannelEnum.playground),
              name: sqlOceanBaseUtf8Bin('Playground Chat'),
              usage_points: 0,
              limit_config: sqlOceanBaseJson(buildLimitWritePayload({})),
              wecom_bot_id: sqlOceanBaseUtf8Bin(
                buildWecomBotIdKey({
                  id: newId,
                  type: PublishChannelEnum.playground,
                  app: null
                })
              ),
              wechat_is_online: 0,
              ...showFields
            })
            .execute(),
        { table: OutLinkTableName }
      );
    });
  }

  async incrementUsagePointsByShareId({
    shareId,
    delta,
    lastTime,
    tx
  }: { shareId: string; delta: number; lastTime?: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDelta = z.number().parse(delta);
    const parsedTime = lastTime !== undefined ? PersistedDateSchema.parse(lastTime) : new Date();
    if (shareId.length === 0) {
      return false;
    }

    const result = await executor
      .updateTable(OutLinkTableName)
      .set({
        usage_points: sql<number>`COALESCE(${sql.ref('usage_points')}, 0) + ${validDelta}`,
        last_time: parsedTime
      })
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      // share_id 为普通摘要索引，限制单行以对齐 Mongo updateOne 语义。
      .limit(1)
      .executeTakeFirst();

    return Number(result.numUpdatedRows ?? 0n) === 1;
  }

  async transferOwnerByApps({
    teamId,
    fromTmbId,
    toTmbId,
    appIds,
    tx
  }: {
    teamId: string;
    fromTmbId: string;
    toTmbId: string;
    appIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validToTmbId = EntityIdStringSchema.parse(toTmbId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromTmbId = this.tryNormalizeId(fromTmbId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || normalizedFromTmbId === null || validAppIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      if (chunk.length === 0) {
        continue;
      }
      const result = await executor
        .updateTable(OutLinkTableName)
        .set({ tmb_id: validToTmbId })
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedFromTmbId)
        .where('app_id', 'in', chunk)
        .executeTakeFirst();

      modified += Number(result.numChangedRows ?? result.numUpdatedRows ?? 0n);
    }

    return modified;
  }

  async transferOwnerByIds({
    teamId,
    ids,
    expectedTmbId,
    nextTmbId,
    tx
  }: {
    teamId: string;
    ids: readonly string[];
    expectedTmbId: string;
    nextTmbId: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validNextTmbId = EntityIdStringSchema.parse(nextTmbId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedExpectedTmbId = this.tryNormalizeId(expectedTmbId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedExpectedTmbId === null || validIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(validIds)) {
      if (chunk.length === 0) {
        continue;
      }
      const result = await executor
        .updateTable(OutLinkTableName)
        .set({ tmb_id: validNextTmbId })
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedExpectedTmbId)
        .executeTakeFirst();

      modified += Number(result.numChangedRows ?? result.numUpdatedRows ?? 0n);
    }

    return modified;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return 0;
    }

    const result = await executor
      .deleteFrom(OutLinkTableName)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return this.deleteInBoundedBatches({
      executeBatch: (limit) =>
        executor
          .deleteFrom(OutLinkTableName)
          .where('team_id', '=', normalizedTeamId)
          .limit(limit)
          .executeTakeFirst()
    });
  }

  async deleteByTeamAndApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      totalDeleted += await this.deleteInBoundedBatches({
        executeBatch: (limit) =>
          executor
            .deleteFrom(OutLinkTableName)
            .where('team_id', '=', normalizedTeamId)
            .where('app_id', 'in', chunk)
            .limit(limit)
            .executeTakeFirst()
      });
    }

    return totalDeleted;
  }

  async setWechatQrAttempt({
    id,
    teamId,
    attemptId,
    tx
  }: { id: string; teamId: string; attemptId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validAttemptId = NonEmptyStringWriteSchema.parse(attemptId);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const result = await executor
      .updateTable(OutLinkTableName)
      .set({
        wechat_qr_attempt_id: sqlOceanBaseUtf8Bin(validAttemptId),
        app: buildJsonPatchExpression({
          column: 'app',
          entries: [['$.qrAttemptId', validAttemptId]]
        })
      })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', PublishChannelEnum.wechat)
      .executeTakeFirst();

    return Number(result.numUpdatedRows ?? 0n) === 1;
  }

  async confirmWechatBinding({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: ConfirmWechatBindingWriteInput;
  } & DbWriteOptions): Promise<ConfirmWechatBindingResult> {
    const executor = this.db(tx);
    const parsed = ConfirmWechatBindingWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return 'expired';
    }

    const result = await executor
      .updateTable(OutLinkTableName)
      .set({
        wechat_token: sqlOceanBaseUtf8Bin(parsed.token),
        wechat_base_url: sqlOceanBaseUtf8Bin(parsed.baseUrl),
        wechat_login_time: sqlOceanBaseUtf8Bin(parsed.loginTime),
        wechat_binding_id: sqlOceanBaseUtf8Bin(parsed.attemptId),
        wechat_is_online: 1,
        wechat_sync_buf: sqlOceanBaseUtf8Bin(''),
        app: buildJsonPatchExpression({
          column: 'app',
          entries: [
            ['$.token', parsed.token],
            ['$.baseUrl', parsed.baseUrl],
            ['$.accountId', parsed.accountId],
            ['$.userId', parsed.userId],
            ['$.status', 'online'],
            ['$.bindingId', parsed.attemptId],
            ['$.loginTime', parsed.loginTime],
            ['$.syncBuf', ''],
            ['$.lastError', '']
          ]
        })
      })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', PublishChannelEnum.wechat)
      .where(sqlBinaryEq('wechat_qr_attempt_id', parsed.attemptId))
      .where((eb) =>
        eb.or([
          eb('wechat_binding_id', 'is', null),
          sqlBinaryNotEquals('wechat_binding_id', parsed.attemptId)
        ])
      )
      .executeTakeFirst();

    if (Number(result.numChangedRows ?? result.numUpdatedRows ?? 0n) > 0) {
      return 'confirmed';
    }

    const existing = await executor
      .selectFrom(OutLinkTableName)
      .select('_id')
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', PublishChannelEnum.wechat)
      .where(sqlBinaryEq('wechat_qr_attempt_id', parsed.attemptId))
      .where(sqlBinaryEq('wechat_binding_id', parsed.attemptId))
      .limit(1)
      .executeTakeFirst();

    return existing !== undefined ? 'already_confirmed' : 'expired';
  }

  async logoutWechatChannel({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const result = await executor
      .updateTable(OutLinkTableName)
      .set({
        wechat_is_online: 0,
        wechat_token: sqlOceanBaseUtf8Bin(''),
        wechat_qr_attempt_id: null,
        app: buildJsonPatchExpression({
          column: 'app',
          entries: [
            ['$.status', 'offline'],
            ['$.token', ''],
            ['$.lastError', '']
          ],
          removePaths: ['$.qrAttemptId']
        })
      })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', PublishChannelEnum.wechat)
      .executeTakeFirst();

    return Number(result.numUpdatedRows ?? 0n) === 1;
  }

  async findActiveWechatByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<OutLinkActiveWechatDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select([
        '_id',
        'share_id',
        'wechat_token',
        'wechat_base_url',
        'wechat_login_time',
        'wechat_binding_id',
        'wechat_sync_buf'
      ])
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', PublishChannelEnum.wechat)
      .where('wechat_is_online', '=', 1)
      .where('wechat_token', 'is not', null)
      .where(sql<SqlBool>`OCTET_LENGTH(${sql.ref('wechat_token')}) > 0`)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return this.parseNullable(
      {
        _id: row._id,
        shareId: row.share_id,
        app: {
          status: 'online' as const,
          token: row.wechat_token,
          baseUrl: row.wechat_base_url,
          loginTime: row.wechat_login_time,
          bindingId: row.wechat_binding_id,
          syncBuf: row.wechat_sync_buf
        }
      },
      OutLinkActiveWechatReadSchema
    );
  }

  async existsActiveWechatByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    if (shareId.length === 0) {
      return false;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select('_id')
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', PublishChannelEnum.wechat)
      .where('wechat_is_online', '=', 1)
      .where('wechat_token', 'is not', null)
      .where(sql<SqlBool>`OCTET_LENGTH(${sql.ref('wechat_token')}) > 0`)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async *iterateOnlineWechatShareIds(params: DbReadOptions = {}): AsyncGenerator<string> {
    const executor = this.readDb({ tx: params.tx, useReadReplica: params.useReadReplica });
    let lastId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(OutLinkTableName)
        .select(['_id', 'share_id'])
        .where('type', '=', PublishChannelEnum.wechat)
        .where('wechat_is_online', '=', 1)
        .where('wechat_token', 'is not', null)
        .where(sql<SqlBool>`OCTET_LENGTH(${sql.ref('wechat_token')}) > 0`)
        .orderBy('_id', 'asc')
        .limit(ONLINE_WECHAT_SCAN_BATCH_SIZE);

      if (lastId !== undefined) {
        query = query.where('_id', '>', lastId);
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }

      lastId = rows[rows.length - 1]?._id;
      const parsed = this.parseList(
        rows.map((row) => ({ shareId: row.share_id })),
        OutLinkShareIdReadSchema
      );
      for (const item of parsed) {
        yield item.shareId;
      }

      if (rows.length < ONLINE_WECHAT_SCAN_BATCH_SIZE) {
        break;
      }
    }
  }

  async existsWechatCursorBinding({
    shareId,
    binding,
    expectedSyncBuf,
    tx,
    useReadReplica
  }: {
    shareId: string;
    binding: OutLinkWechatBindingInput;
    expectedSyncBuf?: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedBinding = OutLinkWechatBindingSchema.parse(binding);
    if (shareId.length === 0) {
      return false;
    }

    const row = await executor
      .selectFrom(OutLinkTableName)
      .select('_id')
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', PublishChannelEnum.wechat)
      .where('wechat_is_online', '=', 1)
      .where(sqlBinaryEq('wechat_token', parsedBinding.token))
      .where((eb) =>
        eb.and([
          parsedBinding.baseUrl !== undefined
            ? sqlBinaryEq('wechat_base_url', parsedBinding.baseUrl)
            : eb('wechat_base_url', 'is', null),
          parsedBinding.loginTime !== undefined
            ? sqlBinaryEq('wechat_login_time', parsedBinding.loginTime)
            : eb('wechat_login_time', 'is', null),
          expectedSyncBuf !== undefined
            ? sqlBinaryEq('wechat_sync_buf', expectedSyncBuf)
            : eb('wechat_sync_buf', 'is', null)
        ])
      )
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async advanceWechatSyncBuf({
    shareId,
    binding,
    expectedSyncBuf,
    nextSyncBuf,
    tx
  }: {
    shareId: string;
    binding: OutLinkWechatBindingInput;
    expectedSyncBuf?: string;
    nextSyncBuf: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsedBinding = OutLinkWechatBindingSchema.parse(binding);
    const validNextSyncBuf = NonEmptyStringWriteSchema.parse(nextSyncBuf);
    if (shareId.length === 0) {
      return false;
    }

    const result = await executor
      .updateTable(OutLinkTableName)
      .set({
        wechat_sync_buf: sqlOceanBaseUtf8Bin(validNextSyncBuf),
        app: buildJsonPatchExpression({
          column: 'app',
          entries: [['$.syncBuf', validNextSyncBuf]]
        })
      })
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', PublishChannelEnum.wechat)
      .where('wechat_is_online', '=', 1)
      .where(sqlBinaryEq('wechat_token', parsedBinding.token))
      .where((eb) =>
        eb.and([
          parsedBinding.baseUrl !== undefined
            ? sqlBinaryEq('wechat_base_url', parsedBinding.baseUrl)
            : eb('wechat_base_url', 'is', null),
          parsedBinding.loginTime !== undefined
            ? sqlBinaryEq('wechat_login_time', parsedBinding.loginTime)
            : eb('wechat_login_time', 'is', null),
          expectedSyncBuf !== undefined
            ? sqlBinaryEq('wechat_sync_buf', expectedSyncBuf)
            : eb('wechat_sync_buf', 'is', null)
        ])
      )
      .limit(1)
      .executeTakeFirst();

    return Number(result.numUpdatedRows ?? 0n) > 0;
  }

  async markWechatPollingError({
    shareId,
    binding,
    lastError,
    tx
  }: {
    shareId: string;
    binding: OutLinkWechatBindingInput;
    lastError: WechatConnectionErrorType;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsedBinding = OutLinkWechatBindingSchema.parse(binding);
    const validLastError = WechatConnectionErrorSchema.parse(lastError);
    if (shareId.length === 0) {
      return false;
    }

    const result = await executor
      .updateTable(OutLinkTableName)
      .set({
        wechat_is_online: 0,
        app: buildJsonPatchExpression({
          column: 'app',
          entries: [
            ['$.status', 'error'],
            ['$.lastError', validLastError]
          ]
        })
      })
      .where('share_id_hash', '=', hashStr(shareId))
      .where(sqlBinaryEq('share_id', shareId))
      .where('type', '=', PublishChannelEnum.wechat)
      .where('wechat_is_online', '=', 1)
      .where(sqlBinaryEq('wechat_token', parsedBinding.token))
      .where((eb) =>
        eb.and([
          parsedBinding.baseUrl !== undefined
            ? sqlBinaryEq('wechat_base_url', parsedBinding.baseUrl)
            : eb('wechat_base_url', 'is', null),
          parsedBinding.loginTime !== undefined
            ? sqlBinaryEq('wechat_login_time', parsedBinding.loginTime)
            : eb('wechat_login_time', 'is', null)
        ])
      )
      .limit(1)
      .executeTakeFirst();

    return Number(result.numChangedRows ?? result.numUpdatedRows ?? 0n) > 0;
  }
}
