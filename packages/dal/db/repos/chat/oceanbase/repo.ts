import { isDeepStrictEqual } from 'node:util';
import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type ExpressionWrapper,
  type SelectQueryBuilder,
  type SqlBool,
  type UpdateObject,
  type WhereInterface
} from 'kysely';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  AppLogErrorFilterWriteSchema,
  AppLogFeedbackTypeWriteSchema,
  AppLogSearchTypeWriteSchema
} from '@fastgpt/global/core/app/logs/type';
import { isUnselectedLogUserFilter } from '@fastgpt/global/core/app/logs/utils';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceReadSchema, ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import {
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  OCEANBASE_INT64_MAX,
  OceanBaseRepositoryBase,
  compareOceanBaseUtf8,
  decodeOceanBaseThreeStateJson,
  decodeOceanBaseThreeStateString,
  parseOceanBaseIntegerColumn,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  parseOceanBaseUtf8Binary,
  sqlCaseInsensitiveContains,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CHAT_CHUNK_SIZE,
  ChatAccessRecordReadSchema,
  ChatAppLogExportRowReadSchema,
  ChatAppLogRowReadSchema,
  ChatAuthCheckReadSchema,
  ChatCleanupBatchSchema,
  ChatExpiredCleanupItemReadSchema,
  ChatHistoryListItemReadSchema,
  ChatHistoryStatusItemReadSchema,
  ChatInitDetailReadSchema,
  ChatLogPushReadSchema,
  ChatMetadataReadSchema,
  ChatPublishSourceGuardReadSchema,
  ChatTitleStateReadSchema,
  ChatVariablesReadSchema,
  ChatWorkflowBuilderTaskSlotReadSchema,
  CompareAndSetPublishSourceWriteSchema,
  CreatePublishSourceChatWriteSchema,
  DEFAULT_APP_LOG_EXPORT_BATCH_SIZE,
  DEFAULT_APP_LOG_EXPORT_LIMIT,
  DEFAULT_APP_LOG_PAGE_LIMIT,
  DEFAULT_CHAT_HISTORY_LIMIT,
  DEFAULT_EXPIRED_CHAT_CLEANUP_LIMIT,
  FinalizeChatRoundWriteSchema,
  MAX_APP_LOG_PAGE_LIMIT,
  MAX_CHAT_HISTORY_LIMIT,
  MAX_EXPIRED_CHAT_CLEANUP_LIMIT,
  SyncFeedbackFlagsWriteSchema,
  UpdateHistoryFieldsWriteSchema,
  UpdateInteractiveChatRoundWriteSchema,
  type ChatAccessRecordDTO,
  type ChatAppLogExportFilter,
  type ChatAppLogExportStream,
  type ChatAppLogFilter,
  type ChatAppLogRowDTO,
  type ChatAppLogSort,
  type ChatAuthCheckDTO,
  type ChatExpiredCleanupItemDTO,
  type ChatHistoryListItemDTO,
  type ChatHistoryScope,
  type ChatHistoryStatusItemDTO,
  type ChatInitDetailDTO,
  type ChatLogPushDTO,
  type ChatMetadataDTO,
  type ChatOwnerAccessScope,
  type ChatPublishSourceGuardDTO,
  type ChatRecordScope,
  type ChatRepository,
  type ChatSourceScope,
  type ChatTitleStateDTO,
  type ChatVariablesDTO,
  type ChatWorkflowBuilderTaskSlotDTO,
  type CompareAndSetPublishSourceWriteInput,
  type CreatePublishSourceChatWriteInput,
  type FinalizeChatRoundWriteInput,
  type SyncFeedbackFlagsWriteInput,
  type UpdateHistoryFieldsWriteInput,
  type UpdateInteractiveChatRoundWriteInput
} from '../repo.type';
import { ChatTableName, type ChatDatabase } from './table';

const KNOWN_CHAT_SOURCE_VALUES = ChatSourceReadSchema.unwrap().options;
const VALID_CHAT_SOURCE_TYPE_VALUES = Object.values(ChatSourceTypeEnum);
const UNIQUE_CHAT_KEY = 'fg_chats_src_app_chat_u';
const TASK_HASH_KEY_RE = /^[A-Za-z0-9_-]+$/;

const assertValidTaskHashKey = (taskHashKey: string): string => {
  if (!TASK_HASH_KEY_RE.test(taskHashKey)) {
    throw new RangeError(`Invalid workflowBuilder taskHashKey: ${taskHashKey}`);
  }
  return taskHashKey;
};

const AppLogFilterArgsSchema = z.object({
  dateStart: PersistedDateSchema,
  dateEnd: PersistedDateSchema,
  feedbackType: AppLogFeedbackTypeWriteSchema.optional(),
  errorFilter: AppLogErrorFilterWriteSchema.optional(),
  searchType: AppLogSearchTypeWriteSchema.optional()
});

const buildPublishSourceDto = (
  type: Buffer | string | null | undefined,
  id: string | null | undefined
): { type: string; id?: string } | undefined => {
  const decodedType = parseOceanBaseUtf8Binary(type);
  if (decodedType === null || decodedType === undefined) {
    return undefined;
  }
  return {
    type: decodedType as string,
    ...(id !== null && id !== undefined ? { id } : {})
  };
};

const parseMetadataObject = (raw: unknown): Record<string, unknown> => {
  const parsed = parseOceanBaseJsonColumn(raw);
  return isPlainRecord(parsed) ? { ...parsed } : {};
};

const resolveChatAppLogSort = (sort?: ChatAppLogSort): { updateTime: 1 | -1; _id: 1 | -1 } => {
  const updateTime: 1 | -1 = sort?.updateTime === 1 ? 1 : -1;
  const _id: 1 | -1 = sort?._id === 1 || sort?._id === -1 ? sort._id : updateTime;
  return { updateTime, _id };
};

const buildNormalizedPublishSourceExpr = () =>
  sql<Buffer>`CASE WHEN COALESCE(${sql.ref('publish_source_type')}, CAST(${sql.ref('source')} AS BINARY)) IN (${sql.join(
    KNOWN_CHAT_SOURCE_VALUES.map((v) => sqlOceanBaseBinary(v))
  )}) THEN COALESCE(${sql.ref('publish_source_type')}, CAST(${sql.ref('source')} AS BINARY)) ELSE ${sqlOceanBaseBinary(ChatSourceEnum.unknown)} END`;

const applyPublishSourceFilter = <T extends WhereInterface<ChatDatabase, typeof ChatTableName>>(
  query: T,
  sources: readonly string[] | undefined
): T | null => {
  if (sources === undefined) {
    return query;
  }
  if (sources.length === 0) {
    return null;
  }
  const uniqueSources = Array.from(new Set(sources));
  return query.where(
    sql<SqlBool>`${buildNormalizedPublishSourceExpr()} IN (${sql.join(
      uniqueSources.map((s) => sqlOceanBaseBinary(s))
    )})`
  ) as T;
};

const MAX_APP_LOG_USER_SLICE_SIZE = 500;
const MAX_APP_LOG_KEY_MERGE_BATCH_SIZE = 1000;
// 单切片回表需叠加原分片筛选（最多 500 个成员参数），分块限制 _id IN 确保单条 SQL 参数 ≤ 1,000（Case B1）。
const APP_LOG_HYDRATE_ID_CHUNK_SIZE = 200;

/**
 * 仅对无成员/反馈/精确 chatId 过滤的报错日志查询固定已有 `fg_chats_app_err_utime` 索引，
 * 避免在正常日志远多于报错日志的偏斜分布下 SeekDB CBO 退化为 `TOP-N SORT + TABLE FULL SCAN`。
 */
const shouldUseAppErrorIndexHint = (
  filter: ChatAppLogFilter,
  slice: AppLogUserFilterSlice
): boolean =>
  filter.errorFilter === 'has_error' &&
  slice.kind === 'all' &&
  (filter.feedbackType === undefined || filter.feedbackType === 'all') &&
  !(filter.chatSearch && filter.searchType === 'chatId');
const APP_LOG_ERROR_INDEX_HINT_RAW = sql<string>`/*+ INDEX(chats fg_chats_app_err_utime) */ ${sql.ref('_id')}`;
const APP_LOG_ERROR_COUNT_EXPR = sql<
  number | string
>`/*+ INDEX(chats fg_chats_app_err_utime) */ COUNT(*)`;

const applyAppLogKeysetCursor = <T extends WhereInterface<ChatDatabase, typeof ChatTableName>>(
  query: T,
  cursor: { updateTime: Date; _id: string },
  sort: { updateTime: 1 | -1; _id: 1 | -1 }
): T => {
  const timeBoundCmp = sort.updateTime === 1 ? '>=' : '<=';
  const timeCmp = sort.updateTime === 1 ? '>' : '<';
  const idCmp = sort._id === 1 ? '>' : '<';
  return query
    .where('update_time', timeBoundCmp, cursor.updateTime)
    .where((eb) =>
      eb.or([
        eb('update_time', timeCmp, cursor.updateTime),
        eb.and([eb('update_time', '=', cursor.updateTime), eb('_id', idCmp, cursor._id)])
      ])
    ) as T;
};

type AppLogUserFilterSlice =
  | { kind: 'all' }
  | { kind: 'combined'; tmbIds: readonly string[]; outLinkUids: readonly string[] }
  | { kind: 'tmbIds'; ids: readonly string[]; outLinkNullOnly: boolean }
  | { kind: 'outLinkUids'; uids: readonly string[] };

const compareAppLogRows = (
  a: { update_time: Date | null; _id: string },
  b: { update_time: Date | null; _id: string },
  sort: ChatAppLogSort
): number => {
  const { updateTime: updateDir, _id: idDir } = resolveChatAppLogSort(sort);
  const ta = a.update_time instanceof Date ? a.update_time.getTime() : 0;
  const tb = b.update_time instanceof Date ? b.update_time.getTime() : 0;
  if (ta !== tb) {
    return (ta < tb ? -1 : 1) * updateDir;
  }
  return compareOceanBaseUtf8(a._id, b._id) * idDir;
};

const decodeProjectedOriginIp = (row: {
  metadata_json_type: unknown;
  metadata_origin_ip_type: unknown;
  metadata_origin_ip: unknown;
}): unknown => {
  const metadataType = parseOceanBaseUtf8Binary(row.metadata_json_type);
  if (typeof metadataType !== 'string' || metadataType.toUpperCase() !== 'OBJECT') {
    return undefined;
  }
  return decodeOceanBaseThreeStateJson(row.metadata_origin_ip, row.metadata_origin_ip_type);
};

const APP_LOG_PAGE_SELECT_COLS = [
  '_id',
  'chat_id',
  'title',
  'title_is_null',
  'custom_title',
  'custom_title_is_null',
  'source',
  'source_name',
  'source_name_is_null',
  'publish_source_type',
  'publish_source_id',
  'update_time',
  'create_time',
  'error_count',
  'out_link_uid',
  'out_link_uid_is_null',
  'tmb_id',
  'app_version_id',
  sql<string | null>`JSON_TYPE(metadata)`.as('metadata_json_type'),
  sql<string | null>`JSON_TYPE(JSON_EXTRACT(metadata, '$.originIp'))`.as('metadata_origin_ip_type'),
  sql<unknown>`JSON_EXTRACT(metadata, '$.originIp')`.as('metadata_origin_ip')
] as const;

const APP_LOG_PAGE_REST_SELECT_COLS = APP_LOG_PAGE_SELECT_COLS.slice(1);

/**
 * 将 `tmbIds` / `outLinkUids` 拆分为互斥且单条 SQL 绑定参数 ≤ 1,000 的切片（Case B1）。
 * 当两者同时非空且 `outLinkUids` 含空串 `''` 时，`tmbIds` 分支仅匹配 `out_link_uid IS NULL`，
 * 将 `''` 独占归入对应 `outLinkUids` 切片，确保各切片严格互斥、计数与归并无重复。
 */
const buildAppLogUserFilterSlices = (
  validTmbIds: readonly string[],
  outLinkUids: readonly string[]
): AppLogUserFilterSlice[] => {
  if (validTmbIds.length === 0 && outLinkUids.length === 0) {
    return [{ kind: 'all' }];
  }
  if (
    validTmbIds.length <= MAX_APP_LOG_USER_SLICE_SIZE &&
    outLinkUids.length <= MAX_APP_LOG_USER_SLICE_SIZE
  ) {
    return [{ kind: 'combined', tmbIds: validTmbIds, outLinkUids }];
  }
  const hasEmptyOutLink = validTmbIds.length > 0 && outLinkUids.includes('');
  const slices: AppLogUserFilterSlice[] = [];
  for (let i = 0; i < validTmbIds.length; i += MAX_APP_LOG_USER_SLICE_SIZE) {
    slices.push({
      kind: 'tmbIds',
      ids: validTmbIds.slice(i, i + MAX_APP_LOG_USER_SLICE_SIZE),
      outLinkNullOnly: hasEmptyOutLink
    });
  }
  for (let i = 0; i < outLinkUids.length; i += MAX_APP_LOG_USER_SLICE_SIZE) {
    slices.push({
      kind: 'outLinkUids',
      uids: outLinkUids.slice(i, i + MAX_APP_LOG_USER_SLICE_SIZE)
    });
  }
  return slices;
};

/** Chat 仓储的 OceanBase（Kysely）策略实现（物理表名保持 `chats`）。 */
export class OceanBaseChatRepository
  extends OceanBaseRepositoryBase<
    ChatDatabase,
    typeof ChatTableName,
    typeof ChatInitDetailReadSchema
  >
  implements ChatRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatTableName,
      readSchema: ChatInitDetailReadSchema,
      runtime
    });
  }

  private resolveOwnerFilter(scope?: ChatOwnerAccessScope):
    | {
        teamId: string;
        tmbId?: string;
        outLinkUid?: string;
      }
    | undefined
    | null {
    if (scope === undefined) {
      return undefined;
    }
    const teamId = this.tryNormalizeId(scope.teamId);
    if (teamId === null) return null;
    const out: { teamId: string; tmbId?: string; outLinkUid?: string } = { teamId };
    if (scope.tmbId !== undefined) {
      const tmbId = this.tryNormalizeId(scope.tmbId);
      if (tmbId === null) return null;
      out.tmbId = tmbId;
    }
    if (scope.outLinkUid !== undefined) {
      out.outLinkUid = scope.outLinkUid;
    }
    return out;
  }

  private buildOwnerPredicate(
    eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>,
    owner: { teamId: string; tmbId?: string; outLinkUid?: string } | undefined
  ): ExpressionWrapper<ChatDatabase, typeof ChatTableName, SqlBool> | null {
    if (owner === undefined) return null;
    const conds: Expression<SqlBool>[] = [eb('team_id', '=', owner.teamId)];
    if (owner.tmbId !== undefined) conds.push(eb('tmb_id', '=', owner.tmbId));
    if (owner.outLinkUid !== undefined) {
      conds.push(eb('out_link_uid', '=', Buffer.from(owner.outLinkUid, 'utf8')));
    }
    return eb.and(conds);
  }

  private applyOwnerFilter<T extends WhereInterface<ChatDatabase, typeof ChatTableName>>(
    query: T,
    owner: { teamId: string; tmbId?: string; outLinkUid?: string } | undefined
  ): T {
    if (owner === undefined) return query;
    return query.where((eb) => this.buildOwnerPredicate(eb, owner)!) as T;
  }

  private resolveHistoryScope(scope: ChatHistoryScope): {
    sourceType: string;
    appId: string;
    teamId?: string;
    tmbId?: string;
    outLinkUid?: string;
    publishSourceType?: string;
    publishSourceId?: string;
    minUpdateTime?: Date;
    sources?: readonly ChatSourceEnum[];
  } | null {
    const validSourceType = ChatSourceTypeSchema.parse(scope.sourceType);
    const appId = this.tryNormalizeId(scope.sourceId);
    if (appId === null) return null;
    const out: {
      sourceType: string;
      appId: string;
      teamId?: string;
      tmbId?: string;
      outLinkUid?: string;
      publishSourceType?: string;
      publishSourceId?: string;
      minUpdateTime?: Date;
      sources?: readonly ChatSourceEnum[];
    } = { sourceType: validSourceType, appId };

    if (scope.teamId !== undefined) {
      const id = this.tryNormalizeId(scope.teamId);
      if (id === null) return null;
      out.teamId = id;
    }
    if (scope.tmbId !== undefined) {
      const id = this.tryNormalizeId(scope.tmbId);
      if (id === null) return null;
      out.tmbId = id;
    }
    if (scope.outLinkUid !== undefined) out.outLinkUid = scope.outLinkUid;
    if (scope.publishSourceType !== undefined) out.publishSourceType = scope.publishSourceType;
    if (scope.publishSourceId !== undefined) {
      const id = this.tryNormalizeId(scope.publishSourceId);
      if (id === null) return null;
      out.publishSourceId = id;
    }
    if (scope.minUpdateTime !== undefined) out.minUpdateTime = scope.minUpdateTime;
    if (scope.sources !== undefined) {
      if (scope.sources.length === 0) return null;
      out.sources = scope.sources;
    }
    return out;
  }

  private buildHistoryScopePredicate(
    eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>,
    scope: NonNullable<ReturnType<OceanBaseChatRepository['resolveHistoryScope']>>
  ): ExpressionWrapper<ChatDatabase, typeof ChatTableName, SqlBool> {
    const conds: Expression<SqlBool>[] = [
      eb('source_type', '=', scope.sourceType),
      eb('app_id', '=', scope.appId)
    ];
    if (scope.teamId !== undefined) conds.push(eb('team_id', '=', scope.teamId));
    if (scope.tmbId !== undefined) conds.push(eb('tmb_id', '=', scope.tmbId));
    if (scope.outLinkUid !== undefined) {
      conds.push(eb('out_link_uid', '=', Buffer.from(scope.outLinkUid, 'utf8')));
    }
    if (scope.publishSourceType !== undefined) {
      conds.push(eb('publish_source_type', '=', Buffer.from(scope.publishSourceType, 'utf8')));
    }
    if (scope.publishSourceId !== undefined) {
      conds.push(eb('publish_source_id', '=', scope.publishSourceId));
    }
    if (scope.minUpdateTime !== undefined) {
      conds.push(eb('update_time', '>=', scope.minUpdateTime));
    }
    if (scope.sources !== undefined) {
      const uniqueSources = Array.from(new Set(scope.sources));
      conds.push(
        sql<SqlBool>`${buildNormalizedPublishSourceExpr()} IN (${sql.join(
          uniqueSources.map((s) => sqlOceanBaseBinary(s))
        )})`
      );
    }
    return eb.and(conds);
  }

  private applyHistoryScope<T extends WhereInterface<ChatDatabase, typeof ChatTableName>>(
    query: T,
    scope: NonNullable<ReturnType<OceanBaseChatRepository['resolveHistoryScope']>>
  ): T | null {
    if (scope.sources !== undefined && scope.sources.length === 0) {
      return null;
    }
    return query.where((eb) => this.buildHistoryScopePredicate(eb, scope)) as T;
  }

  private resolveWorkflowBuilderOwner({
    sourceId,
    teamId,
    tmbId,
    chatId
  }: {
    sourceId: string;
    teamId: string;
    tmbId: string;
    chatId: string;
  }) {
    const appId = this.tryNormalizeId(sourceId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (
      appId === null ||
      normalizedTeamId === null ||
      normalizedTmbId === null ||
      chatId.length === 0
    ) {
      return null;
    }
    return { appId, teamId: normalizedTeamId, tmbId: normalizedTmbId, chatId };
  }

  private resolveAppLogUserSlices(filter: ChatAppLogFilter): AppLogUserFilterSlice[] | null {
    if (
      isUnselectedLogUserFilter(
        filter.tmbIds ? [...filter.tmbIds] : undefined,
        filter.outLinkUids ? [...filter.outLinkUids] : undefined
      )
    ) {
      return null;
    }
    if (!filter.tmbIds?.length && !filter.outLinkUids?.length) {
      return [{ kind: 'all' }];
    }
    const validTmbIds = filter.tmbIds?.length
      ? Array.from(
          new Set(
            filter.tmbIds
              .map((id) => this.tryNormalizeId(id))
              .filter((id): id is string => id !== null)
          )
        )
      : [];
    const outLinkUids = filter.outLinkUids?.length ? Array.from(new Set(filter.outLinkUids)) : [];
    if (validTmbIds.length === 0 && outLinkUids.length === 0) {
      return null;
    }
    return buildAppLogUserFilterSlices(validTmbIds, outLinkUids);
  }

  private applyAppLogFilter<O>(
    baseQuery: SelectQueryBuilder<ChatDatabase, typeof ChatTableName, O>,
    filter: ChatAppLogFilter,
    userSlice: AppLogUserFilterSlice = { kind: 'all' }
  ): SelectQueryBuilder<ChatDatabase, typeof ChatTableName, O> | null {
    const appId = this.tryNormalizeId(filter.appId);
    if (appId === null) {
      return null;
    }
    const parsedFilter = AppLogFilterArgsSchema.parse({
      dateStart: filter.dateStart,
      dateEnd: filter.dateEnd,
      feedbackType: filter.feedbackType,
      errorFilter: filter.errorFilter,
      searchType: filter.searchType
    });

    let q = baseQuery
      .where('source_type', '=', ChatSourceTypeEnum.app)
      .where('app_id', '=', appId)
      .where('update_time', 'is not', null)
      .where('update_time', '>=', parsedFilter.dateStart)
      .where('update_time', '<=', parsedFilter.dateEnd);

    if (parsedFilter.errorFilter === 'has_error') {
      q = q.where('has_error', '=', 1);
    }

    const sourceFiltered = applyPublishSourceFilter(q, filter.sources);
    if (sourceFiltered === null) {
      return null;
    }
    q = sourceFiltered;

    const goodCol = filter.unreadOnly ? 'has_unread_good_feedback' : 'has_good_feedback';
    const badCol = filter.unreadOnly ? 'has_unread_bad_feedback' : 'has_bad_feedback';
    if (parsedFilter.feedbackType === 'has_feedback') {
      q = q.where((eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) =>
        eb.or([eb(goodCol, '=', 1), eb(badCol, '=', 1)])
      );
    } else if (parsedFilter.feedbackType === 'good' || parsedFilter.feedbackType === 'bad') {
      q = q.where(parsedFilter.feedbackType === 'good' ? goodCol : badCol, '=', 1);
    }

    if (userSlice.kind === 'tmbIds') {
      q = q
        .where('tmb_id', 'in', [...userSlice.ids])
        .where((eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) =>
          userSlice.outLinkNullOnly
            ? eb('out_link_uid', 'is', null)
            : eb.or([eb('out_link_uid', 'is', null), eb('out_link_uid', '=', Buffer.alloc(0))])
        );
    } else if (userSlice.kind === 'outLinkUids') {
      q = q.where(sqlOceanBaseVarbinaryIn('out_link_uid', userSlice.uids));
    } else if (userSlice.kind === 'combined') {
      q = q.where((eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) => {
        const branches: Expression<SqlBool>[] = [];
        if (userSlice.tmbIds.length > 0) {
          branches.push(
            eb.and([
              eb('tmb_id', 'in', [...userSlice.tmbIds]),
              eb.or([eb('out_link_uid', 'is', null), eb('out_link_uid', '=', Buffer.alloc(0))])
            ])
          );
        }
        if (userSlice.outLinkUids.length > 0) {
          branches.push(sqlOceanBaseVarbinaryIn('out_link_uid', userSlice.outLinkUids));
        }
        return eb.or(branches);
      });
    }

    if (filter.chatSearch && (parsedFilter.searchType === 'chatId' || filter.chatSearch.trim())) {
      if (parsedFilter.searchType === 'chatId') {
        q = q.where('chat_id', '=', Buffer.from(filter.chatSearch, 'utf8'));
      } else {
        const keyword = filter.chatSearch;
        q = q.where((eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) => {
          const branches = [
            // VARBINARY 列直接 LOWER 不会折叠大小写，须先 CONVERT 回 utf8mb4 再走统一原语。
            ...(parsedFilter.searchType === 'title'
              ? []
              : [
                  sqlCaseInsensitiveContains(
                    sql`CONVERT(${sql.ref('chat_id')} USING utf8mb4)`,
                    keyword
                  )
                ]),
            sqlCaseInsensitiveContains('title', keyword),
            sqlCaseInsensitiveContains('custom_title', keyword)
          ];
          return eb.or(branches);
        });
      }
    }

    if (filter.cursor !== undefined) {
      const cursorId = this.tryNormalizeId(filter.cursor.id);
      if (cursorId === null || !Number.isFinite(filter.cursor.timestamp)) {
        return null;
      }
      const cursorDate = new Date(filter.cursor.timestamp);
      q = q
        .where('update_time', '<=', cursorDate)
        .where((eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) =>
          eb.or([
            eb('update_time', '<', cursorDate),
            eb.and([eb('update_time', '=', cursorDate), eb('_id', '<', cursorId)])
          ])
        );
    }

    return q;
  }

  // ---------------------------------------------------------------------------
  // 窄投影只读查询
  // ---------------------------------------------------------------------------

  async findInitDetailBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    scope,
    tx,
    useReadReplica
  }: ChatRecordScope & {
    scope?: ChatOwnerAccessScope;
  } & DbReadOptions): Promise<ChatInitDetailDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    const owner = this.resolveOwnerFilter(scope);
    if (appId === null || owner === null || chatId.length === 0) {
      return null;
    }

    let query = executor
      .selectFrom(ChatTableName)
      .select([
        '_id',
        'chat_id',
        'team_id',
        'tmb_id',
        'source_type',
        'app_id',
        'out_link_uid',
        'publish_source_type',
        'publish_source_id',
        'source',
        'title',
        'custom_title',
        'has_been_read',
        'variable_list',
        'welcome_text',
        'variables',
        'plugin_inputs',
        'metadata'
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'));
    query = this.applyOwnerFilter(query, owner);

    const row = await query.executeTakeFirst();
    if (row === undefined) {
      return null;
    }

    return this.parseRow(
      {
        _id: row._id,
        chatId: parseOceanBaseUtf8Binary(row.chat_id),
        teamId: row.team_id,
        tmbId: row.tmb_id,
        sourceType: row.source_type,
        sourceId: row.app_id,
        outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid),
        publishSource: buildPublishSourceDto(row.publish_source_type, row.publish_source_id),
        source: row.source,
        title: row.title,
        customTitle: row.custom_title,
        hasBeenRead: parseOceanBaseTinyIntBoolean(row.has_been_read),
        variableList: parseOceanBaseJsonColumn(row.variable_list),
        welcomeText: row.welcome_text,
        variables: parseOceanBaseJsonColumn(row.variables),
        pluginInputs: parseOceanBaseJsonColumn(row.plugin_inputs),
        metadata: parseOceanBaseJsonColumn(row.metadata)
      },
      ChatInitDetailReadSchema
    );
  }

  async findAuthCheckBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatAuthCheckDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select([
        '_id',
        'team_id',
        'tmb_id',
        'out_link_uid',
        'publish_source_type',
        'publish_source_id'
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow(
          {
            _id: row._id,
            teamId: row.team_id,
            tmbId: row.tmb_id,
            outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid),
            publishSource: buildPublishSourceDto(row.publish_source_type, row.publish_source_id)
          },
          ChatAuthCheckReadSchema
        )
      : null;
  }

  async findPublishSourceGuardBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatPublishSourceGuardDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select([
        '_id',
        'cleanup_id',
        'team_id',
        'publish_source_type',
        'publish_source_id',
        'out_link_uid'
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow(
          {
            _id: row._id,
            ...(row.cleanup_id !== null ? { cleanupId: row.cleanup_id } : {}),
            teamId: row.team_id,
            publishSource: buildPublishSourceDto(row.publish_source_type, row.publish_source_id),
            outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid)
          },
          ChatPublishSourceGuardReadSchema
        )
      : null;
  }

  async findVariablesBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatSourceScope & { chatId?: string } & DbReadOptions): Promise<ChatVariablesDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId === undefined || chatId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select(['_id', 'variables'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow(
          { _id: row._id, variables: parseOceanBaseJsonColumn(row.variables) },
          ChatVariablesReadSchema
        )
      : null;
  }

  async findMetadataBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    activeOnly = false,
    tx,
    useReadReplica
  }: ChatRecordScope & {
    teamId?: string;
    tmbId?: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<ChatMetadataDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }

    let query = executor
      .selectFrom(ChatTableName)
      .select(['_id', 'metadata'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'));
    if (activeOnly) query = query.where('delete_time', 'is', null);
    if (teamId !== undefined) {
      const id = this.tryNormalizeId(teamId);
      if (id === null) return null;
      query = query.where('team_id', '=', id);
    }
    if (tmbId !== undefined) {
      const id = this.tryNormalizeId(tmbId);
      if (id === null) return null;
      query = query.where('tmb_id', '=', id);
    }

    const row = await query.executeTakeFirst();
    return row !== undefined
      ? this.parseRow(
          { _id: row._id, metadata: parseOceanBaseJsonColumn(row.metadata) },
          ChatMetadataReadSchema
        )
      : null;
  }

  async findTitleStateBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatTitleStateDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select(['_id', 'title', 'custom_title'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow(
          { _id: row._id, title: row.title, customTitle: row.custom_title },
          ChatTitleStateReadSchema
        )
      : null;
  }

  async findLogPushBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatLogPushDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select([
        '_id',
        'chat_id',
        'title',
        'tmb_id',
        'out_link_uid',
        'source',
        'publish_source_type',
        'publish_source_id'
      ])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();

    return row !== undefined
      ? this.parseRow(
          {
            _id: row._id,
            chatId: parseOceanBaseUtf8Binary(row.chat_id),
            title: row.title,
            tmbId: row.tmb_id,
            outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid),
            source: row.source,
            publishSource: buildPublishSourceDto(row.publish_source_type, row.publish_source_id)
          },
          ChatLogPushReadSchema
        )
      : null;
  }

  async existsByScope({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    activeOnly = false,
    tx,
    useReadReplica
  }: ChatRecordScope & {
    teamId?: string;
    tmbId?: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return false;
    }

    let query = executor
      .selectFrom(ChatTableName)
      .select('_id')
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'));
    if (activeOnly) query = query.where('delete_time', 'is', null);
    if (teamId !== undefined) {
      const id = this.tryNormalizeId(teamId);
      if (id === null) return false;
      query = query.where('team_id', '=', id);
    }
    if (tmbId !== undefined) {
      const id = this.tryNormalizeId(tmbId);
      if (id === null) return false;
      query = query.where('tmb_id', '=', id);
    }

    return (await query.executeTakeFirst()) !== undefined;
  }

  async listAccessRecordsBySource({
    sourceType,
    sourceId,
    chatIds,
    tx,
    useReadReplica
  }: ChatSourceScope & { chatIds?: readonly string[] } & DbReadOptions): Promise<
    ChatAccessRecordDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null) {
      return [];
    }

    const mapAccess = (row: {
      chat_id: Buffer | string;
      team_id: string;
      tmb_id: string;
      out_link_uid: Buffer | string | null;
      cleanup_id: string | null;
    }) =>
      this.parseRow(
        {
          chatId: parseOceanBaseUtf8Binary(row.chat_id),
          teamId: row.team_id,
          tmbId: row.tmb_id,
          outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid),
          ...(row.cleanup_id !== null ? { cleanupId: row.cleanup_id } : {})
        },
        ChatAccessRecordReadSchema
      );

    if (chatIds !== undefined) {
      const uniqueChatIds = Array.from(new Set(chatIds));
      if (uniqueChatIds.length === 0) {
        return [];
      }
      const results: ChatAccessRecordDTO[] = [];
      for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
        let query = executor
          .selectFrom(ChatTableName)
          .select(['chat_id', 'team_id', 'tmb_id', 'out_link_uid', 'cleanup_id'])
          .where('source_type', '=', validSourceType)
          .where('app_id', '=', appId)
          .where(sqlOceanBaseVarbinaryIn('chat_id', chunk));
        // 活跃事务内按 _id 升序加排他行锁，阻止清理确认与续聊/改绑并发交错（I2/I5）。
        if (tx !== undefined) {
          query = query.orderBy('_id', 'asc').forUpdate();
        }
        const rows = await query.execute();
        results.push(...rows.map(mapAccess));
      }
      return results;
    }

    let query = executor
      .selectFrom(ChatTableName)
      .select(['chat_id', 'team_id', 'tmb_id', 'out_link_uid', 'cleanup_id'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId);
    if (tx !== undefined) {
      query = query.orderBy('_id', 'asc').forUpdate();
    }
    const rows = await query.execute();
    return rows.map(mapAccess);
  }

  // ---------------------------------------------------------------------------
  // 历史会话管理
  // ---------------------------------------------------------------------------

  async listHistoryPage({
    scope,
    startCreateTime,
    endCreateTime,
    startUpdateTime,
    endUpdateTime,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    scope: ChatHistoryScope;
    startCreateTime?: Date;
    endCreateTime?: Date;
    startUpdateTime?: Date;
    endUpdateTime?: Date;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ list: ChatHistoryListItemDTO[]; total: number }> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedScope = this.resolveHistoryScope(scope);
    if (parsedScope === null) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CHAT_HISTORY_LIMIT,
      maxLimit: MAX_CHAT_HISTORY_LIMIT
    });

    if (parsedScope.sources !== undefined && parsedScope.sources.length === 0) {
      return { list: [], total: 0 };
    }

    const whereHistory = (eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) => {
      const conds: ExpressionWrapper<ChatDatabase, typeof ChatTableName, SqlBool>[] = [
        eb('delete_time', 'is', null),
        this.buildHistoryScopePredicate(eb, parsedScope)
      ];
      if (startCreateTime !== undefined) conds.push(eb('create_time', '>=', startCreateTime));
      if (endCreateTime !== undefined) conds.push(eb('create_time', '<=', endCreateTime));
      if (startUpdateTime !== undefined) conds.push(eb('update_time', '>=', startUpdateTime));
      if (endUpdateTime !== undefined) conds.push(eb('update_time', '<=', endUpdateTime));
      return eb.and(conds);
    };

    const safeOffsetBig = BigInt(safeOffset);
    const exceedsInt64 =
      safeOffsetBig >= OCEANBASE_INT64_MAX ||
      safeOffsetBig + BigInt(safeLimit) > OCEANBASE_INT64_MAX;
    const rows = exceedsInt64
      ? []
      : await executor
          .selectFrom(ChatTableName)
          .where(whereHistory)
          .select([
            'chat_id',
            'app_id',
            'title',
            'custom_title',
            'top',
            'update_time',
            'has_been_read'
          ])
          .orderBy('top', 'desc')
          .orderBy('update_time', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute();

    const countRow = await executor
      .selectFrom(ChatTableName)
      .where(whereHistory)
      .select((eb) => eb.fn.countAll<number | string>().as('cnt'))
      .executeTakeFirst();

    return {
      list: this.parseList(
        rows.map((row) => ({
          chatId: parseOceanBaseUtf8Binary(row.chat_id),
          sourceId: row.app_id,
          title: row.title,
          customTitle: row.custom_title,
          top: parseOceanBaseTinyIntBoolean(row.top),
          updateTime: row.update_time,
          hasBeenRead: parseOceanBaseTinyIntBoolean(row.has_been_read)
        })),
        ChatHistoryListItemReadSchema
      ),
      total: Number(countRow?.cnt ?? 0)
    };
  }

  async listHistoryStatuses({
    scope,
    chatIds,
    tx,
    useReadReplica
  }: {
    scope: ChatHistoryScope;
    chatIds: readonly string[];
  } & DbReadOptions): Promise<ChatHistoryStatusItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedScope = this.resolveHistoryScope(scope);
    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (parsedScope === null || uniqueChatIds.length === 0) {
      return [];
    }

    const collected: ChatHistoryStatusItemDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
      const base = this.applyHistoryScope(
        executor.selectFrom(ChatTableName).where('delete_time', 'is', null),
        parsedScope
      );
      if (base === null) {
        return [];
      }
      const rows = await base
        .select(['chat_id', 'update_time', 'has_been_read'])
        .where(sqlOceanBaseVarbinaryIn('chat_id', chunk))
        .execute();
      collected.push(
        ...this.parseList(
          rows.map((row) => ({
            chatId: parseOceanBaseUtf8Binary(row.chat_id),
            updateTime: row.update_time,
            hasBeenRead: parseOceanBaseTinyIntBoolean(row.has_been_read)
          })),
          ChatHistoryStatusItemReadSchema
        )
      );
    }
    return collected;
  }

  async listActiveChatIdsByHistoryScope({
    scope,
    tx,
    useReadReplica
  }: { scope: ChatHistoryScope } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedScope = this.resolveHistoryScope(scope);
    if (parsedScope === null) {
      return [];
    }

    const query = this.applyHistoryScope(
      executor.selectFrom(ChatTableName).where('delete_time', 'is', null),
      parsedScope
    );
    if (query === null) {
      return [];
    }
    const rows = await query.select('chat_id').execute();
    return rows
      .map((row) => parseOceanBaseUtf8Binary(row.chat_id))
      .filter((chatId: unknown): chatId is string => typeof chatId === 'string');
  }

  async softDeleteByHistoryScope({
    scope,
    chatId,
    chatIds,
    deleteTime,
    tx
  }: {
    scope: ChatHistoryScope;
    chatId?: string;
    chatIds?: readonly string[];
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const parsedScope = this.resolveHistoryScope(scope);
    if (parsedScope === null) {
      return 0;
    }
    const resolvedDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();

    if (chatId !== undefined) {
      if (chatId.length === 0) {
        return 0;
      }
      const query = this.applyHistoryScope(executor.updateTable(ChatTableName), parsedScope);
      if (query === null) return 0;
      const res = await query
        .set({ delete_time: resolvedDeleteTime })
        .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
        .limit(1)
        .executeTakeFirst();
      return Number(res.numUpdatedRows ?? 0n);
    }

    if (chatIds !== undefined) {
      const uniqueChatIds = Array.from(new Set(chatIds));
      if (uniqueChatIds.length === 0) {
        return 0;
      }
      let matchedTotal = 0;
      for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
        const query = this.applyHistoryScope(executor.updateTable(ChatTableName), parsedScope);
        if (query === null) return 0;
        const res = await query
          .set({ delete_time: resolvedDeleteTime })
          .where(sqlOceanBaseVarbinaryIn('chat_id', chunk))
          .executeTakeFirst();
        matchedTotal += Number(res.numUpdatedRows ?? 0n);
      }
      return matchedTotal;
    }

    const query = this.applyHistoryScope(executor.updateTable(ChatTableName), parsedScope);
    if (query === null) return 0;
    const res = await query.set({ delete_time: resolvedDeleteTime }).executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n);
  }

  async updateHistoryFields({
    scope,
    chatId,
    data,
    tx
  }: {
    scope: ChatHistoryScope;
    chatId: string;
    data: UpdateHistoryFieldsWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = UpdateHistoryFieldsWriteSchema.parse(data);
    const parsedScope = this.resolveHistoryScope(scope);
    if (parsedScope === null || chatId.length === 0) {
      return false;
    }

    const query = this.applyHistoryScope(executor.updateTable(ChatTableName), parsedScope);
    if (query === null) return false;
    const updateSet: UpdateObject<ChatDatabase, typeof ChatTableName> = {
      update_time: parsed.updateTime
    };
    if (parsed.title !== undefined) {
      updateSet.title = sqlOceanBaseUtf8Bin(parsed.title);
      updateSet.title_is_null = 0;
    }
    if (parsed.customTitle !== undefined) {
      updateSet.custom_title = sqlOceanBaseUtf8Bin(parsed.customTitle);
      updateSet.custom_title_is_null = 0;
    }
    if (parsed.top !== undefined) updateSet.top = parsed.top ? 1 : 0;

    const res = await query
      .set(updateSet)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .limit(1)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  // ---------------------------------------------------------------------------
  // 对话生命周期写入
  // ---------------------------------------------------------------------------

  async createPublishSourceChat({
    data,
    tx
  }: { data: CreatePublishSourceChatWriteInput } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const parsed = CreatePublishSourceChatWriteSchema.parse(data);
    // 对齐 Mongoose 默认值：数组列初始化为 []，空 object（variables/metadata）因 minimize 省略为 NULL；JSON 经 Buffer 绑定规避 NO_BACKSLASH_ESCAPES 报错。
    const metadataExpr =
      parsed.appSandboxEnabled !== undefined
        ? sqlOceanBaseJson({ [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: parsed.appSandboxEnabled })
        : null;

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(ChatTableName)
          .values({
            _id: createEntityId(),
            source_type: parsed.sourceType,
            app_id: this.normalizeId(parsed.sourceId),
            chat_id: Buffer.from(parsed.chatId, 'utf8'),
            team_id: this.normalizeId(parsed.teamId),
            tmb_id: this.normalizeId(parsed.tmbId),
            publish_source_type: Buffer.from(parsed.publishSource.type, 'utf8'),
            publish_source_id:
              parsed.publishSource.id !== undefined
                ? this.normalizeId(parsed.publishSource.id)
                : null,
            source: parsed.source,
            source_name:
              parsed.sourceName !== undefined ? sqlOceanBaseUtf8Bin(parsed.sourceName) : null,
            source_name_is_null: 0,
            out_link_uid:
              parsed.outLinkUid !== undefined ? Buffer.from(parsed.outLinkUid, 'utf8') : null,
            out_link_uid_is_null: 0,
            title: sqlOceanBaseUtf8Bin(''),
            title_is_null: 0,
            top: 0,
            variable_list: sqlOceanBaseJson([]),
            plugin_inputs: sqlOceanBaseJson([]),
            variables: null,
            metadata: metadataExpr,
            error_count: 0,
            summary_llm_input_tokens: 0,
            summary_llm_output_tokens: 0,
            create_time: parsed.now,
            update_time: parsed.now,
            has_been_read: 0
          })
          .executeTakeFirst(),
      { constraint: UNIQUE_CHAT_KEY }
    );
  }

  async compareAndSetPublishSource({
    data,
    tx
  }: { data: CompareAndSetPublishSourceWriteInput } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CompareAndSetPublishSourceWriteSchema.parse(data);
    const chatRowId = this.normalizeId(parsed.id);
    const teamId = this.normalizeId(parsed.teamId);

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatTableName)
        .select(['_id', 'publish_source_type', 'publish_source_id', 'out_link_uid', 'metadata'])
        .where('_id', '=', chatRowId)
        .where('team_id', '=', teamId)
        .where('cleanup_id', 'is', null)
        .forUpdate()
        .executeTakeFirst();

      if (existing === undefined) {
        return false;
      }

      if (parsed.guardMode === 'publishSourceAndUser') {
        const expectedType = parsed.expectedPublishSource?.type ?? null;
        const expectedId =
          parsed.expectedPublishSource?.id !== undefined
            ? (this.tryNormalizeId(parsed.expectedPublishSource.id) ??
              parsed.expectedPublishSource.id)
            : null;
        const expectedUid = parsed.expectedOutLinkUid ?? null;
        const existingUid = parseOceanBaseUtf8Binary(existing.out_link_uid);
        if (
          parseOceanBaseUtf8Binary(existing.publish_source_type) !== expectedType ||
          existing.publish_source_id !== expectedId ||
          existingUid !== expectedUid
        ) {
          return false;
        }
      } else if (parsed.guardMode === 'userOnly') {
        const expectedUid = parsed.expectedOutLinkUid ?? null;
        if (parseOceanBaseUtf8Binary(existing.out_link_uid) !== expectedUid) {
          return false;
        }
      }

      const nextMetadata =
        parsed.appSandboxEnabled !== undefined
          ? {
              ...parseMetadataObject(existing.metadata),
              [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: parsed.appSandboxEnabled
            }
          : undefined;

      await this.withUniqueConflict(
        () =>
          exec
            .updateTable(ChatTableName)
            .set({
              source_type: parsed.sourceType,
              app_id: this.normalizeId(parsed.sourceId),
              chat_id: Buffer.from(parsed.chatId, 'utf8'),
              team_id: teamId,
              tmb_id: this.normalizeId(parsed.tmbId),
              publish_source_type: Buffer.from(parsed.publishSource.type, 'utf8'),
              publish_source_id:
                parsed.publishSource.id !== undefined
                  ? this.normalizeId(parsed.publishSource.id)
                  : null,
              source: parsed.source,
              source_name:
                parsed.sourceName !== undefined ? sqlOceanBaseUtf8Bin(parsed.sourceName) : null,
              source_name_is_null: 0,
              out_link_uid:
                parsed.outLinkUid !== undefined ? Buffer.from(parsed.outLinkUid, 'utf8') : null,
              out_link_uid_is_null: 0,
              update_time: parsed.now,
              has_been_read: 0,
              ...(nextMetadata !== undefined ? { metadata: sqlOceanBaseJson(nextMetadata) } : {})
            })
            .where('_id', '=', existing._id)
            .executeTakeFirst(),
        { constraint: UNIQUE_CHAT_KEY }
      );
      return true;
    });
  }

  async finalizeRound({
    data,
    tx
  }: { data: FinalizeChatRoundWriteInput } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = FinalizeChatRoundWriteSchema.parse(data);
    const appId = this.tryNormalizeId(parsed.sourceId);
    if (appId === null) {
      return false;
    }

    const updateSet: UpdateObject<ChatDatabase, typeof ChatTableName> = {
      team_id: this.normalizeId(parsed.teamId),
      tmb_id: this.normalizeId(parsed.tmbId),
      source_type: parsed.sourceType,
      app_id: appId,
      chat_id: Buffer.from(parsed.chatId, 'utf8'),
      variables: sqlOceanBaseJson(parsed.variables),
      metadata: sqlOceanBaseJson(parsed.metadata),
      update_time: parsed.updateTime,
      has_been_read: 0,
      summary_llm_input_tokens: sql`summary_llm_input_tokens + ${parsed.llmInputTokensDelta}`,
      summary_llm_output_tokens: sql`summary_llm_output_tokens + ${parsed.llmOutputTokensDelta}`
    };
    if (parsed.appVersionId !== undefined) {
      updateSet.app_version_id = this.normalizeId(parsed.appVersionId);
    }
    if (parsed.variableList !== undefined) {
      updateSet.variable_list = sqlOceanBaseJson(parsed.variableList);
    }
    if (parsed.welcomeText !== undefined) {
      updateSet.welcome_text = sqlOceanBaseUtf8Bin(parsed.welcomeText);
    }
    if (parsed.pluginInputs !== undefined) {
      updateSet.plugin_inputs = sqlOceanBaseJson(parsed.pluginInputs);
    }
    if (parsed.outLinkUid !== undefined) {
      updateSet.out_link_uid = Buffer.from(parsed.outLinkUid, 'utf8');
      updateSet.out_link_uid_is_null = 0;
    }
    if (parsed.errorCountDelta > 0) {
      updateSet.error_count = sql`error_count + ${parsed.errorCountDelta}`;
    }

    const res = await executor
      .updateTable(ChatTableName)
      .set(updateSet)
      .where('source_type', '=', parsed.sourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(parsed.chatId, 'utf8'))
      .where('cleanup_id', 'is', null)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateInteractiveRound({
    data,
    tx
  }: { data: UpdateInteractiveChatRoundWriteInput } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateInteractiveChatRoundWriteSchema.parse(data);
    const appId = this.tryNormalizeId(parsed.sourceId);
    if (appId === null) {
      return false;
    }

    const chatIdBuf = Buffer.from(parsed.chatId, 'utf8');
    if (parsed.appSandboxEnabled === undefined) {
      const updateSet: UpdateObject<ChatDatabase, typeof ChatTableName> = {
        update_time: parsed.updateTime,
        summary_llm_input_tokens: sql`summary_llm_input_tokens + ${parsed.llmInputTokensDelta}`,
        summary_llm_output_tokens: sql`summary_llm_output_tokens + ${parsed.llmOutputTokensDelta}`
      };
      if (parsed.variables !== undefined) {
        updateSet.variables = sqlOceanBaseJson(parsed.variables);
      }
      if (parsed.errorCountDelta > 0) {
        updateSet.error_count = sql`error_count + ${parsed.errorCountDelta}`;
      }
      const res = await writeTx.executor
        .updateTable(ChatTableName)
        .set(updateSet)
        .where('source_type', '=', parsed.sourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', chatIdBuf)
        .where('cleanup_id', 'is', null)
        .executeTakeFirst();
      return Number(res.numUpdatedRows ?? 0n) > 0;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatTableName)
        .select(['_id', 'metadata'])
        .where('source_type', '=', parsed.sourceType)
        .where('app_id', '=', appId)
        .where('chat_id', '=', chatIdBuf)
        .where('cleanup_id', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const nextMetadata = parseMetadataObject(existing.metadata);
      nextMetadata[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY] = parsed.appSandboxEnabled;

      const updateSet: UpdateObject<ChatDatabase, typeof ChatTableName> = {
        update_time: parsed.updateTime,
        metadata: sqlOceanBaseJson(nextMetadata),
        summary_llm_input_tokens: sql`summary_llm_input_tokens + ${parsed.llmInputTokensDelta}`,
        summary_llm_output_tokens: sql`summary_llm_output_tokens + ${parsed.llmOutputTokensDelta}`
      };
      if (parsed.variables !== undefined) {
        updateSet.variables = sqlOceanBaseJson(parsed.variables);
      }
      if (parsed.errorCountDelta > 0) {
        updateSet.error_count = sql`error_count + ${parsed.errorCountDelta}`;
      }
      await exec
        .updateTable(ChatTableName)
        .set(updateSet)
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async markRoundFailed({
    sourceType,
    sourceId,
    chatId,
    updateTime,
    tx
  }: ChatRecordScope & { updateTime?: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return false;
    }
    const resolvedTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();

    const res = await executor
      .updateTable(ChatTableName)
      .set({ update_time: resolvedTime, has_been_read: 0 })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .where('cleanup_id', 'is', null)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async markAsRead({
    sourceType,
    sourceId,
    chatId,
    scope,
    updateTime,
    tx
  }: ChatRecordScope & {
    scope?: ChatOwnerAccessScope;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    const owner = this.resolveOwnerFilter(scope);
    if (appId === null || owner === null || chatId.length === 0) {
      return false;
    }
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : undefined;

    let query = executor
      .updateTable(ChatTableName)
      .set({
        has_been_read: 1,
        ...(resolvedUpdateTime !== undefined ? { update_time: resolvedUpdateTime } : {})
      })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'));
    query = this.applyOwnerFilter(query, owner);

    const res = await query.executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateGeneratedTitle({
    sourceType,
    sourceId,
    chatId,
    title,
    tx
  }: ChatRecordScope & { title: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return false;
    }

    const res = await executor
      .updateTable(ChatTableName)
      .set({ title: sqlOceanBaseUtf8Bin(title), title_is_null: 0 })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0 && Number(res.numChangedRows ?? 0n) > 0;
  }

  async lockForFeedbackUpdate({
    sourceType,
    sourceId,
    chatId,
    tx
  }: ChatRecordScope & { tx: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return false;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select('_id')
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .forUpdate()
      .executeTakeFirst();
    return row !== undefined;
  }

  async syncFeedbackFlags({
    sourceType,
    sourceId,
    chatId,
    flags,
    tx
  }: ChatRecordScope & { flags: SyncFeedbackFlagsWriteInput } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const parsedFlags = SyncFeedbackFlagsWriteSchema.parse(flags);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || chatId.length === 0) {
      return false;
    }

    const res = await executor
      .updateTable(ChatTableName)
      .set({
        has_good_feedback: parsedFlags.hasGoodFeedback ? 1 : null,
        has_bad_feedback: parsedFlags.hasBadFeedback ? 1 : null,
        has_unread_good_feedback: parsedFlags.hasUnreadGoodFeedback ? 1 : null,
        has_unread_bad_feedback: parsedFlags.hasUnreadBadFeedback ? 1 : null
      })
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('chat_id', '=', Buffer.from(chatId, 'utf8'))
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async reassignChatId({
    sourceType,
    sourceId,
    fromChatId,
    toChatId,
    tx
  }: ChatSourceScope & { fromChatId: string; toChatId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    if (appId === null || fromChatId.length === 0 || toChatId.length === 0) {
      return 0;
    }

    const res = await this.withUniqueConflict(
      () =>
        executor
          .updateTable(ChatTableName)
          .set({ chat_id: Buffer.from(toChatId, 'utf8') })
          .where('source_type', '=', validSourceType)
          .where('app_id', '=', appId)
          .where('chat_id', '=', Buffer.from(fromChatId, 'utf8'))
          .executeTakeFirst(),
      { constraint: UNIQUE_CHAT_KEY }
    );
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }

  async markCleanupBatch(params: Parameters<ChatRepository['markCleanupBatch']>[0]) {
    const executor = this.db(params.tx);
    const validSourceType = ChatSourceTypeSchema.parse(params.sourceType);
    const appId = this.tryNormalizeId(params.sourceId);
    const owner = this.resolveOwnerFilter(params.scope);
    if (appId === null || owner === null || params.chatIds.length === 0) {
      return 0;
    }
    const { cleanupId } = ChatCleanupBatchSchema.parse(params);
    const uniqueChatIds = Array.from(new Set(params.chatIds));
    let matchedTotal = 0;

    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
      let query = executor
        .updateTable(ChatTableName)
        .set({
          cleanup_id: cleanupId,
          delete_time: sql`UTC_TIMESTAMP(3)`
        })
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('cleanup_id', 'is', null)
        .where(sqlOceanBaseVarbinaryIn('chat_id', chunk));
      query = this.applyOwnerFilter(query, owner);
      const res = await query.executeTakeFirst();
      matchedTotal += Number(res.numUpdatedRows ?? 0n);
    }
    return matchedTotal;
  }

  async listCleanupBatch(params: Parameters<ChatRepository['listCleanupBatch']>[0]) {
    const executor = this.readDb({ tx: params.tx, useReadReplica: false });
    const validSourceType = ChatSourceTypeSchema.parse(params.sourceType);
    const appId = this.tryNormalizeId(params.sourceId);
    if (appId === null) {
      return [];
    }
    const { cleanupId } = ChatCleanupBatchSchema.parse(params);
    const rows = await executor
      .selectFrom(ChatTableName)
      .select(['chat_id', 'team_id', 'tmb_id', 'out_link_uid'])
      .where('source_type', '=', validSourceType)
      .where('app_id', '=', appId)
      .where('cleanup_id', '=', cleanupId)
      .execute();

    return rows.map((row) =>
      this.parseRow(
        {
          chatId: parseOceanBaseUtf8Binary(row.chat_id),
          teamId: row.team_id,
          tmbId: row.tmb_id,
          outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid)
        },
        ChatAccessRecordReadSchema
      )
    );
  }

  async *iteratePendingCleanups(staleAfterMs: number) {
    const executor = this.readDb({ useReadReplica: false });
    const before = new Date((await this.getServerTime()).getTime() - staleAfterMs);
    let lastCleanupId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(ChatTableName)
        .select(['cleanup_id', 'source_type', 'app_id'])
        .where('cleanup_id', 'is not', null)
        .where('delete_time', '<=', before);
      if (lastCleanupId !== undefined) {
        query = query.where('cleanup_id', '>', lastCleanupId);
      } else {
        // 首屏显式提供最小合法字符串下界，让 SeekDB 命中 fg_chats_pending_cleanup 范围扫描而非主表全扫。
        query = query.where('cleanup_id', '>=', '');
      }
      const rows = await query.orderBy('cleanup_id', 'asc').limit(100).execute();
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const parsed = this.parseRow(
          {
            cleanupId: row.cleanup_id,
            sourceType: row.source_type,
            appId: row.app_id
          },
          ChatCleanupBatchSchema.omit({ sourceId: true }).extend({
            appId: ChatCleanupBatchSchema.shape.sourceId
          })
        );
        if (parsed.cleanupId === lastCleanupId) continue;
        lastCleanupId = parsed.cleanupId;
        yield {
          cleanupId: parsed.cleanupId,
          sourceType: parsed.sourceType,
          sourceId: parsed.appId
        };
      }

      if (rows.length < 100) {
        break;
      }
    }
  }

  async deleteBySource({
    sourceType,
    sourceId,
    limit,
    chatIds,
    scope,
    tx
  }: ChatSourceScope & {
    limit?: number;
    chatIds?: readonly string[];
    scope?: ChatOwnerAccessScope;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    const owner = this.resolveOwnerFilter(scope);
    if (appId === null || owner === null) {
      return 0;
    }

    const orderByColumns = ['chat_id', '_id'] as const;
    const buildScope =
      (chunk?: readonly string[]) =>
      (eb: ExpressionBuilder<ChatDatabase, typeof ChatTableName>) => {
        const conds: Expression<SqlBool>[] = [
          eb('source_type', '=', validSourceType),
          eb('app_id', '=', appId)
        ];
        const ownerCond = this.buildOwnerPredicate(eb, owner);
        if (ownerCond !== null) {
          conds.push(ownerCond);
        }
        if (chunk !== undefined) {
          conds.push(sqlOceanBaseVarbinaryIn('chat_id', chunk));
        }
        return eb.and(conds);
      };

    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OCEANBASE_DELETE_BATCH_LIMIT) {
        throw new RangeError('Invalid deletion page size');
      }
      const uniqueChatIds = chatIds !== undefined ? Array.from(new Set(chatIds)) : undefined;
      if (uniqueChatIds !== undefined && uniqueChatIds.length === 0) {
        return 0;
      }

      const chunks: Array<string[] | undefined> =
        uniqueChatIds !== undefined ? this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE) : [undefined];
      let deletedTotal = 0;
      for (const chunk of chunks) {
        const deleted = await this.deleteManyPage({
          limit: limit - deletedTotal,
          applyScope: buildScope(chunk),
          orderByColumns,
          tx
        });
        deletedTotal += deleted;
        if (deletedTotal >= limit || (chunks.length === 1 && deleted > 0)) {
          return deletedTotal;
        }
      }
      return deletedTotal;
    }

    if (chatIds === undefined) {
      if (tx === undefined) {
        return this.deleteAllPages({
          applyScope: buildScope(),
          orderByColumns
        });
      }
      const res = await executor.deleteFrom(ChatTableName).where(buildScope()).executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    const uniqueChatIds = Array.from(new Set(chatIds));
    if (uniqueChatIds.length === 0) {
      return 0;
    }

    let deletedTotal = 0;
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
      const res = await executor
        .deleteFrom(ChatTableName)
        .where(buildScope(chunk))
        .executeTakeFirst();
      deletedTotal += Number(res.numDeletedRows ?? 0n);
    }
    return deletedTotal;
  }

  // ---------------------------------------------------------------------------
  // 应用日志分页、统计与流式导出
  // ---------------------------------------------------------------------------

  async listAppLogsPage({
    filter,
    sort = { updateTime: -1 },
    skip = 0,
    limit,
    tx,
    useReadReplica = true
  }: {
    filter: ChatAppLogFilter;
    sort?: ChatAppLogSort;
    skip?: number;
    limit?: number;
  } & DbReadOptions): Promise<ChatAppLogRowDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    if (filter.cursor !== undefined && ((sort.updateTime ?? -1) !== -1 || sort._id !== -1)) {
      throw new RangeError(
        'ChatRepository.listAppLogsPage with filter.cursor requires sort { updateTime: -1, _id: -1 }'
      );
    }
    const slices = this.resolveAppLogUserSlices(filter);
    if (slices === null) {
      return [];
    }

    const safeSkip = clampQueryOffset(skip);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_APP_LOG_PAGE_LIMIT,
      maxLimit: MAX_APP_LOG_PAGE_LIMIT
    });
    const safeSkipBig = BigInt(safeSkip);
    if (
      safeSkipBig >= OCEANBASE_INT64_MAX ||
      safeSkipBig + BigInt(safeLimit) > OCEANBASE_INT64_MAX
    ) {
      return [];
    }
    const resolvedSort = resolveChatAppLogSort(sort);
    const updateDir = resolvedSort.updateTime === 1 ? 'asc' : 'desc';
    const idDir = resolvedSort._id === 1 ? 'asc' : 'desc';

    let rows: Array<{
      _id: string;
      chat_id: Buffer | string;
      title: string | null;
      title_is_null: number;
      custom_title: string | null;
      custom_title_is_null: number;
      source: string;
      source_name: string | null;
      source_name_is_null: number;
      publish_source_type: Buffer | string | null;
      publish_source_id: string | null;
      update_time: Date | null;
      create_time: Date | null;
      error_count: number;
      out_link_uid: Buffer | string | null;
      out_link_uid_is_null: number;
      tmb_id: string;
      app_version_id: string | null;
      metadata_json_type: string | null;
      metadata_origin_ip_type: string | null;
      metadata_origin_ip: unknown;
    }> = [];

    if (slices.length === 1) {
      const filtered = this.applyAppLogFilter(
        executor.selectFrom(ChatTableName),
        filter,
        slices[0]
      );
      if (filtered === null) {
        return [];
      }
      rows = await filtered
        .select(() =>
          shouldUseAppErrorIndexHint(filter, slices[0]!)
            ? [APP_LOG_ERROR_INDEX_HINT_RAW.as('_id'), ...APP_LOG_PAGE_REST_SELECT_COLS]
            : [...APP_LOG_PAGE_SELECT_COLS]
        )
        .orderBy('update_time', updateDir)
        .orderBy('_id', idDir)
        .limit(safeLimit)
        .offset(safeSkip)
        .execute();
    } else {
      // 多分片仅维护定长游标批（≤ 1,000）做 k-路归并，边弹出边丢弃前 safeSkip 项，避免深偏移触发栈溢出与内存线性膨胀；
      // 回表时按来源分片复用完整筛选条件并校验排序键，跳过并发续聊/撤赞后不再匹配或移位的记录并继续补齐页内条数。
      type KeyRow = { _id: string; update_time: Date | null };
      type KeySliceState = {
        sliceIdx: number;
        slice: AppLogUserFilterSlice;
        cursor: { updateTime: Date; _id: string } | undefined;
        buffer: KeyRow[];
        idx: number;
        exhausted: boolean;
      };
      type SelectedKey = {
        _id: string;
        expectedTimeMs: number | null;
        sliceIdx: number;
      };
      const states: KeySliceState[] = slices.map((slice, sliceIdx) => ({
        sliceIdx,
        slice,
        cursor: undefined,
        buffer: [],
        idx: 0,
        exhausted: false
      }));
      const emittedIds = new Set<string>();
      let consumedBig = 0n;
      const refill = async (state: KeySliceState): Promise<boolean> => {
        if (state.exhausted || state.idx < state.buffer.length) return true;
        const skipRemainingBig = consumedBig < safeSkipBig ? safeSkipBig - consumedBig : 0n;
        const needRowsBig = BigInt(safeLimit - rows.length);
        const remainingBig = skipRemainingBig + needRowsBig;
        if (remainingBig <= 0n) {
          state.exhausted = true;
          return true;
        }
        const pageLimit =
          remainingBig < BigInt(MAX_APP_LOG_KEY_MERGE_BATCH_SIZE)
            ? Number(remainingBig)
            : MAX_APP_LOG_KEY_MERGE_BATCH_SIZE;
        const filtered = this.applyAppLogFilter(
          executor.selectFrom(ChatTableName),
          filter,
          state.slice
        );
        if (filtered === null) {
          return false;
        }
        const sliceKeys = await filtered
          .$if(state.cursor !== undefined, (qb) =>
            applyAppLogKeysetCursor(qb, state.cursor!, resolvedSort)
          )
          .select(['_id', 'update_time'])
          .orderBy('update_time', updateDir)
          .orderBy('_id', idDir)
          .limit(pageLimit)
          .execute();
        state.buffer = sliceKeys;
        state.idx = 0;
        if (sliceKeys.length === 0) {
          state.exhausted = true;
          return true;
        }
        const lastRaw = sliceKeys[sliceKeys.length - 1]!;
        if (!(lastRaw.update_time instanceof Date)) {
          state.exhausted = true;
          return true;
        }
        state.cursor = {
          updateTime: lastRaw.update_time,
          _id: String(lastRaw._id)
        };
        if (sliceKeys.length < pageLimit) {
          state.exhausted = true;
        }
        return true;
      };

      while (rows.length < safeLimit) {
        const needed = safeLimit - rows.length;
        const selected: SelectedKey[] = [];
        while (selected.length < needed) {
          let bestState: KeySliceState | undefined;
          for (const state of states) {
            if (state.idx >= state.buffer.length && !state.exhausted) {
              const ok = await refill(state);
              if (!ok) {
                return [];
              }
            }
            if (state.idx >= state.buffer.length) continue;
            const candidate = state.buffer[state.idx]!;
            if (
              bestState === undefined ||
              compareAppLogRows(candidate, bestState.buffer[bestState.idx]!, resolvedSort) < 0
            ) {
              bestState = state;
            }
          }
          if (bestState === undefined) break;
          const chosen = bestState.buffer[bestState.idx]!;
          bestState.idx += 1;
          if (bestState.idx >= bestState.buffer.length) {
            bestState.buffer = [];
            bestState.idx = 0;
          }
          if (consumedBig < safeSkipBig) {
            consumedBig += 1n;
            continue;
          }
          consumedBig += 1n;
          if (emittedIds.has(chosen._id)) {
            continue;
          }
          selected.push({
            _id: chosen._id,
            expectedTimeMs:
              chosen.update_time instanceof Date ? chosen.update_time.getTime() : null,
            sliceIdx: bestState.sliceIdx
          });
        }

        if (selected.length === 0) break;

        const idsBySlice = new Map<number, string[]>();
        for (const entry of selected) {
          const list = idsBySlice.get(entry.sliceIdx);
          if (list !== undefined) {
            list.push(entry._id);
          } else {
            idsBySlice.set(entry.sliceIdx, [entry._id]);
          }
        }

        const hydratedById = new Map<string, (typeof rows)[number]>();
        for (const [sliceIdx, ids] of idsBySlice) {
          for (const idChunk of this.chunkBatch(ids, APP_LOG_HYDRATE_ID_CHUNK_SIZE)) {
            const filtered = this.applyAppLogFilter(
              executor.selectFrom(ChatTableName),
              filter,
              slices[sliceIdx]!
            );
            if (filtered === null) {
              continue;
            }
            const hydratedChunk = await filtered
              .select(APP_LOG_PAGE_SELECT_COLS)
              .where('_id', 'in', idChunk)
              .execute();
            for (const row of hydratedChunk) {
              hydratedById.set(row._id, row);
            }
          }
        }

        for (const entry of selected) {
          if (rows.length >= safeLimit) break;
          const row = hydratedById.get(entry._id);
          if (row === undefined || emittedIds.has(row._id)) continue;
          const actualTimeMs = row.update_time instanceof Date ? row.update_time.getTime() : null;
          if (actualTimeMs !== entry.expectedTimeMs) continue;
          emittedIds.add(row._id);
          rows.push(row);
        }

        if (
          rows.length < safeLimit &&
          states.every((state) => state.exhausted && state.idx >= state.buffer.length)
        ) {
          break;
        }
      }
    }

    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        chatId: parseOceanBaseUtf8Binary(row.chat_id),
        title: decodeOceanBaseThreeStateString(row.title, row.title_is_null),
        customTitle: decodeOceanBaseThreeStateString(row.custom_title, row.custom_title_is_null),
        source: row.source,
        sourceName: decodeOceanBaseThreeStateString(row.source_name, row.source_name_is_null),
        publishSource: buildPublishSourceDto(row.publish_source_type, row.publish_source_id),
        updateTime: row.update_time,
        createTime: row.create_time,
        errorCount: parseOceanBaseIntegerColumn(row.error_count),
        outLinkUid: decodeOceanBaseThreeStateString(row.out_link_uid, row.out_link_uid_is_null),
        tmbId: row.tmb_id,
        appVersionId: row.app_version_id,
        originIp: decodeProjectedOriginIp(row)
      })),
      ChatAppLogRowReadSchema
    );
  }

  async countAppLogs({
    filter,
    tx,
    useReadReplica = true
  }: { filter: ChatAppLogFilter } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const slices = this.resolveAppLogUserSlices(filter);
    if (slices === null) {
      return 0;
    }

    let total = 0;
    for (const slice of slices) {
      const filtered = this.applyAppLogFilter(executor.selectFrom(ChatTableName), filter, slice);
      if (filtered === null) {
        return 0;
      }
      const row = await filtered
        .select((eb) =>
          shouldUseAppErrorIndexHint(filter, slice)
            ? APP_LOG_ERROR_COUNT_EXPR.as('cnt')
            : eb.fn.countAll<number | string>().as('cnt')
        )
        .executeTakeFirst();
      total += Number(row?.cnt ?? 0);
    }
    return total;
  }

  openAppLogExportStream({
    filter,
    needVersionName,
    needVariables,
    limit = DEFAULT_APP_LOG_EXPORT_LIMIT,
    batchSize = DEFAULT_APP_LOG_EXPORT_BATCH_SIZE,
    tx,
    useReadReplica = true
  }: {
    filter: ChatAppLogExportFilter;
    needVersionName: boolean;
    needVariables: boolean;
    limit?: number;
    batchSize?: number;
  } & DbReadOptions): ChatAppLogExportStream {
    const executor = this.readDb({ tx, useReadReplica });
    if ('cursor' in filter && (filter as ChatAppLogFilter).cursor !== undefined) {
      throw new RangeError('ChatRepository.openAppLogExportStream does not support filter.cursor');
    }
    const slices = this.resolveAppLogUserSlices(filter);
    const check =
      slices !== null
        ? this.applyAppLogFilter(executor.selectFrom(ChatTableName), filter, slices[0])
        : null;
    if (slices === null || check === null) {
      return {
        async *[Symbol.asyncIterator]() {
          return;
        },
        close: async () => undefined
      };
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_APP_LOG_EXPORT_LIMIT,
      maxLimit: DEFAULT_APP_LOG_EXPORT_LIMIT
    });
    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_APP_LOG_EXPORT_BATCH_SIZE,
      maxLimit: 5000
    });

    const exportSort = resolveChatAppLogSort();
    const selectCols = [
      '_id',
      'chat_id',
      'title',
      'title_is_null',
      'custom_title',
      'custom_title_is_null',
      'source',
      'source_name',
      'source_name_is_null',
      'publish_source_type',
      'publish_source_id',
      'update_time',
      'create_time',
      'error_count',
      'out_link_uid',
      'out_link_uid_is_null',
      'tmb_id',
      sql<string | null>`JSON_TYPE(metadata)`.as('metadata_json_type'),
      sql<string | null>`JSON_TYPE(JSON_EXTRACT(metadata, '$.originIp'))`.as(
        'metadata_origin_ip_type'
      ),
      sql<unknown>`JSON_EXTRACT(metadata, '$.originIp')`.as('metadata_origin_ip'),
      ...(needVariables
        ? ([
            'variables',
            sql<string | null>`JSON_TYPE(variables)`.as('variables_json_type')
          ] as const)
        : []),
      ...(needVersionName ? (['app_version_id'] as const) : [])
    ] as const;
    const exportRestSelectCols = selectCols.slice(1);

    let closed = false;
    const close = async () => {
      closed = true;
    };
    const applyAppLogFilterRef = (
      base: SelectQueryBuilder<ChatDatabase, typeof ChatTableName, Record<string, never>>,
      slice: AppLogUserFilterSlice
    ) => this.applyAppLogFilter(base, filter, slice);
    const parseList = (rows: readonly unknown[]) =>
      this.parseList(rows, ChatAppLogExportRowReadSchema);
    const toExportMetadata = (row: Record<string, unknown>) => {
      const metadataType = parseOceanBaseUtf8Binary(row.metadata_json_type);
      if (typeof metadataType !== 'string') {
        return undefined;
      }
      const normalizedType = metadataType.toUpperCase();
      if (normalizedType === 'NULL') {
        return null;
      }
      if (normalizedType !== 'OBJECT') {
        return undefined;
      }
      const originIp = decodeOceanBaseThreeStateJson(
        row.metadata_origin_ip,
        row.metadata_origin_ip_type
      );
      return originIp !== undefined ? { originIp } : {};
    };
    const toExportRow = (row: Record<string, unknown>) => {
      const metadata = toExportMetadata(row);
      return {
        _id: row._id,
        chatId: parseOceanBaseUtf8Binary(row.chat_id),
        title: decodeOceanBaseThreeStateString(row.title, row.title_is_null),
        customTitle: decodeOceanBaseThreeStateString(row.custom_title, row.custom_title_is_null),
        source: row.source,
        sourceName: decodeOceanBaseThreeStateString(row.source_name, row.source_name_is_null),
        publishSource: buildPublishSourceDto(
          row.publish_source_type as Buffer | string | null,
          row.publish_source_id as string | null
        ),
        updateTime: row.update_time,
        createTime: row.create_time,
        errorCount: parseOceanBaseIntegerColumn(row.error_count),
        outLinkUid: decodeOceanBaseThreeStateString(row.out_link_uid, row.out_link_uid_is_null),
        tmbId: row.tmb_id,
        ...(needVersionName ? { appVersionId: row.app_version_id } : {}),
        ...(needVariables
          ? { variables: decodeOceanBaseThreeStateJson(row.variables, row.variables_json_type) }
          : {}),
        ...(metadata !== undefined ? { metadata } : {})
      };
    };

    return {
      async *[Symbol.asyncIterator]() {
        let emitted = 0;

        try {
          if (slices.length === 1) {
            let lastCursor: { updateTime: Date; _id: string } | undefined;
            while (!closed && emitted < safeLimit) {
              const pageLimit = Math.min(safeBatchSize, safeLimit - emitted);
              const cursor = lastCursor;
              const filtered = applyAppLogFilterRef(executor.selectFrom(ChatTableName), slices[0]!);
              if (filtered === null) break;
              const rows = (await filtered
                .$if(cursor !== undefined, (qb) => applyAppLogKeysetCursor(qb, cursor!, exportSort))
                .select(() =>
                  slices.length === 1 && shouldUseAppErrorIndexHint(filter, slices[0]!)
                    ? [APP_LOG_ERROR_INDEX_HINT_RAW.as('_id'), ...exportRestSelectCols]
                    : [...selectCols]
                )
                .orderBy('update_time', 'desc')
                .orderBy('_id', 'desc')
                .limit(pageLimit)
                .execute()) as Record<string, unknown>[];
              if (rows.length === 0) break;

              const lastRaw = rows[rows.length - 1]!;
              lastCursor = {
                updateTime: lastRaw.update_time as Date,
                _id: String(lastRaw._id)
              };

              for (const row of rows) {
                if (closed || emitted >= safeLimit) break;
                const parsed = parseList([toExportRow(row)]);
                if (parsed[0] !== undefined) {
                  emitted += 1;
                  yield parsed[0];
                }
              }

              if (rows.length < pageLimit) break;
            }
            return;
          }

          // 多切片（tmbIds / outLinkUids > 500）互斥按 (update_time desc, _id desc) k-路归并，保障单条 SQL 参数有界且顺序严格一致。
          type SliceState = {
            slice: AppLogUserFilterSlice;
            cursor: { updateTime: Date; _id: string } | undefined;
            buffer: Record<string, unknown>[];
            idx: number;
            exhausted: boolean;
          };
          const states: SliceState[] = slices.map((slice) => ({
            slice,
            cursor: undefined,
            buffer: [],
            idx: 0,
            exhausted: false
          }));
          const refill = async (state: SliceState) => {
            if (state.exhausted || state.idx < state.buffer.length) return;
            const pageLimit = Math.min(safeBatchSize, safeLimit - emitted);
            if (pageLimit <= 0) {
              state.exhausted = true;
              return;
            }
            const cursor = state.cursor;
            const filtered = applyAppLogFilterRef(executor.selectFrom(ChatTableName), state.slice);
            if (filtered === null) {
              state.exhausted = true;
              return;
            }
            const rows = (await filtered
              .$if(cursor !== undefined, (qb) => applyAppLogKeysetCursor(qb, cursor!, exportSort))
              .select(selectCols)
              .orderBy('update_time', 'desc')
              .orderBy('_id', 'desc')
              .limit(pageLimit)
              .execute()) as Record<string, unknown>[];
            state.buffer = rows;
            state.idx = 0;
            if (rows.length === 0) {
              state.exhausted = true;
              return;
            }
            const lastRaw = rows[rows.length - 1]!;
            state.cursor = {
              updateTime: lastRaw.update_time as Date,
              _id: String(lastRaw._id)
            };
            if (rows.length < pageLimit) {
              state.exhausted = true;
            }
          };

          while (!closed && emitted < safeLimit) {
            let bestState: SliceState | undefined;
            for (const state of states) {
              if (state.idx >= state.buffer.length && !state.exhausted) {
                await refill(state);
              }
              if (state.idx >= state.buffer.length) continue;
              const candidate = state.buffer[state.idx]!;
              if (bestState === undefined) {
                bestState = state;
                continue;
              }
              const bestRow = bestState.buffer[bestState.idx]!;
              if (
                compareAppLogRows(
                  {
                    update_time: candidate.update_time as Date | null,
                    _id: String(candidate._id)
                  },
                  { update_time: bestRow.update_time as Date | null, _id: String(bestRow._id) },
                  exportSort
                ) < 0
              ) {
                bestState = state;
              }
            }
            if (bestState === undefined) break;
            const raw = bestState.buffer[bestState.idx]!;
            bestState.idx += 1;
            const parsed = parseList([toExportRow(raw)]);
            if (parsed[0] !== undefined) {
              emitted += 1;
              yield parsed[0];
            }
          }
        } finally {
          await close();
        }
      },
      close
    };
  }

  // ---------------------------------------------------------------------------
  // Pro Workflow Builder 与过期清理
  // ---------------------------------------------------------------------------

  async findWorkflowBuilderTaskSlot({
    sourceId,
    teamId,
    tmbId,
    chatId,
    taskHashKey,
    tx,
    useReadReplica
  }: {
    sourceId: string;
    teamId: string;
    tmbId: string;
    chatId: string;
    taskHashKey?: string;
  } & DbReadOptions): Promise<ChatWorkflowBuilderTaskSlotDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const safeHashKey = taskHashKey !== undefined ? assertValidTaskHashKey(taskHashKey) : undefined;
    const owner = this.resolveWorkflowBuilderOwner({ sourceId, teamId, tmbId, chatId });
    if (owner === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatTableName)
      .select('metadata')
      .where('source_type', '=', ChatSourceTypeEnum.workflowBuilder)
      .where('app_id', '=', owner.appId)
      .where('team_id', '=', owner.teamId)
      .where('tmb_id', '=', owner.tmbId)
      .where('chat_id', '=', Buffer.from(owner.chatId, 'utf8'))
      .where('delete_time', 'is', null)
      .executeTakeFirst();
    if (row === undefined) {
      return null;
    }

    const metadata = parseMetadataObject(row.metadata);
    const currentTask = metadata.workflowBuilderTask;
    const taskByKey =
      safeHashKey !== undefined && isPlainRecord(metadata.workflowBuilderTasks)
        ? metadata.workflowBuilderTasks[safeHashKey]
        : undefined;

    return this.parseRow({ currentTask, taskByKey }, ChatWorkflowBuilderTaskSlotReadSchema);
  }

  async compareAndSetWorkflowBuilderTask({
    sourceId,
    teamId,
    tmbId,
    chatId,
    taskHashKey,
    task,
    expectedTask,
    tx
  }: {
    sourceId: string;
    teamId: string;
    tmbId: string;
    chatId: string;
    taskHashKey: string;
    task: Record<string, unknown>;
    expectedTask?: Record<string, unknown>;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const safeHashKey = assertValidTaskHashKey(taskHashKey);
    const owner = this.resolveWorkflowBuilderOwner({ sourceId, teamId, tmbId, chatId });
    if (owner === null) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatTableName)
        .select(['_id', 'metadata'])
        .where('source_type', '=', ChatSourceTypeEnum.workflowBuilder)
        .where('app_id', '=', owner.appId)
        .where('team_id', '=', owner.teamId)
        .where('tmb_id', '=', owner.tmbId)
        .where('chat_id', '=', Buffer.from(owner.chatId, 'utf8'))
        .where('delete_time', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const metadata = parseMetadataObject(existing.metadata);
      const tasksMap = isPlainRecord(metadata.workflowBuilderTasks)
        ? { ...metadata.workflowBuilderTasks }
        : undefined;
      const hasTaskByKey =
        tasksMap !== undefined &&
        Object.hasOwn(tasksMap, safeHashKey) &&
        tasksMap[safeHashKey] !== undefined;
      const currentTask = metadata.workflowBuilderTask;

      if (expectedTask !== undefined) {
        const matched = hasTaskByKey
          ? isDeepStrictEqual(tasksMap![safeHashKey], expectedTask)
          : isDeepStrictEqual(currentTask, expectedTask);
        if (!matched) {
          return false;
        }
      } else {
        if (hasTaskByKey) {
          return false;
        }
        if (isPlainRecord(currentTask) && currentTask.taskId === task.taskId) {
          return false;
        }
      }

      const nextMetadata: Record<string, unknown> = {
        ...metadata,
        workflowBuilderTask: task,
        workflowBuilderTasks: {
          ...(tasksMap ?? {}),
          [safeHashKey]: task
        }
      };

      await exec
        .updateTable(ChatTableName)
        .set({ metadata: sqlOceanBaseJson(nextMetadata) })
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async clearWorkflowBuilderCurrentTask({
    sourceId,
    teamId,
    tmbId,
    chatId,
    expectedTask,
    tx
  }: {
    sourceId: string;
    teamId: string;
    tmbId: string;
    chatId: string;
    expectedTask: Record<string, unknown>;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const owner = this.resolveWorkflowBuilderOwner({ sourceId, teamId, tmbId, chatId });
    if (owner === null) {
      return false;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatTableName)
        .select(['_id', 'metadata'])
        .where('source_type', '=', ChatSourceTypeEnum.workflowBuilder)
        .where('app_id', '=', owner.appId)
        .where('team_id', '=', owner.teamId)
        .where('tmb_id', '=', owner.tmbId)
        .where('chat_id', '=', Buffer.from(owner.chatId, 'utf8'))
        .where('delete_time', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      const metadata = parseMetadataObject(existing.metadata);
      if (!isDeepStrictEqual(metadata.workflowBuilderTask, expectedTask)) {
        return false;
      }

      delete metadata.workflowBuilderTask;
      await exec
        .updateTable(ChatTableName)
        .set({ metadata: sqlOceanBaseJson(metadata) })
        .where('_id', '=', existing._id)
        .executeTakeFirst();
      return true;
    });
  }

  async listTeamIdsUpdatedBefore({
    before,
    tx,
    useReadReplica
  }: { before: Date } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedBefore = PersistedDateSchema.parse(before);
    const rows = await executor
      .selectFrom(ChatTableName)
      .select('team_id')
      .distinct()
      .where('update_time', '<=', parsedBefore)
      .execute();
    return dedupeNonEmptyStrings(rows.map((row) => row.team_id));
  }

  async confirmExpiredForCleanup({
    sourceType,
    sourceId,
    teamId,
    before,
    candidates,
    tx
  }: Parameters<ChatRepository['confirmExpiredForCleanup']>[0]): Promise<
    ChatExpiredCleanupItemDTO[]
  > {
    const executor = this.db(tx);
    const validSourceType = ChatSourceTypeSchema.parse(sourceType);
    const appId = this.tryNormalizeId(sourceId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || appId === null || candidates.length === 0) {
      return [];
    }

    const expected = new Map(candidates.map((item) => [item._id, item]));
    const uniqueChatIds = Array.from(new Set(candidates.map((item) => item.chatId)));
    const confirmed: ChatExpiredCleanupItemDTO[] = [];

    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(ChatTableName)
        .select([
          '_id',
          'team_id',
          'app_id',
          'source_type',
          'chat_id',
          'update_time',
          'cleanup_id',
          'tmb_id',
          'out_link_uid'
        ])
        .where('source_type', '=', validSourceType)
        .where('app_id', '=', appId)
        .where('team_id', '=', normalizedTeamId)
        .where('cleanup_id', 'is', null)
        .where('update_time', '<', before)
        .where(sqlOceanBaseVarbinaryIn('chat_id', chunk))
        // 在删除事务内按 _id 升序加 FOR UPDATE 行锁并复核版本与归属，持锁直至删除或标记完成（I2/I5）。
        .orderBy('_id', 'asc')
        .forUpdate()
        .execute();

      for (const parsed of this.parseList(
        rows.map((row) => ({
          _id: row._id,
          updateTime: row.update_time,
          sourceType: row.source_type,
          sourceId: row.app_id,
          chatId: parseOceanBaseUtf8Binary(row.chat_id),
          tmbId: row.tmb_id,
          outLinkUid: parseOceanBaseUtf8Binary(row.out_link_uid)
        })),
        ChatExpiredCleanupItemReadSchema
      )) {
        const candidate = expected.get(parsed._id);
        if (
          candidate?.chatId === parsed.chatId &&
          candidate.sourceId === parsed.sourceId &&
          candidate.sourceType === parsed.sourceType &&
          candidate.updateTime.getTime() === parsed.updateTime.getTime()
        ) {
          confirmed.push(parsed);
        }
      }
    }

    return confirmed;
  }

  async listExpiredForCleanup({
    teamId,
    before,
    after,
    limit = DEFAULT_EXPIRED_CHAT_CLEANUP_LIMIT,
    tx,
    useReadReplica
  }: {
    teamId: string;
    before: Date;
    after?: Pick<ChatExpiredCleanupItemDTO, '_id' | 'updateTime'>;
    limit?: number;
  } & DbReadOptions): Promise<ChatExpiredCleanupItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedBefore = PersistedDateSchema.parse(before);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EXPIRED_CHAT_CLEANUP_LIMIT,
      maxLimit: MAX_EXPIRED_CHAT_CLEANUP_LIMIT
    });

    let query = executor
      .selectFrom(ChatTableName)
      .select(['_id', 'update_time', 'app_id', 'source_type', 'chat_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('update_time', '<', parsedBefore)
      .where('cleanup_id', 'is', null)
      .where('source_type', 'in', VALID_CHAT_SOURCE_TYPE_VALUES);

    if (after !== undefined) {
      const afterId = this.tryNormalizeId(after._id);
      if (afterId === null) {
        throw new RangeError(`Invalid keyset cursor id: ${after._id}`);
      }
      const parsedAfterUpdateTime = PersistedDateSchema.safeParse(after.updateTime);
      if (!parsedAfterUpdateTime.success) {
        throw new RangeError('Invalid keyset cursor sortValue for field "updateTime"');
      }
      const afterUpdateTime = parsedAfterUpdateTime.data;
      query = query
        .where('update_time', '<=', afterUpdateTime)
        .where((eb) =>
          eb.or([
            eb('update_time', '<', afterUpdateTime),
            eb.and([eb('update_time', '=', afterUpdateTime), eb('_id', '<', afterId)])
          ])
        );
    }

    const rows = await query
      .orderBy('update_time', 'desc')
      .orderBy('_id', 'desc')
      .limit(safeLimit)
      .execute();

    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        updateTime: row.update_time,
        sourceType: row.source_type,
        sourceId: row.app_id,
        chatId: parseOceanBaseUtf8Binary(row.chat_id)
      })),
      ChatExpiredCleanupItemReadSchema
    );
  }
}
