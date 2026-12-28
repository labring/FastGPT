import type { FilterQuery, ProjectionType } from 'mongoose';
import z from 'zod';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  APP_SANDBOX_ENABLED_CHAT_METADATA_KEY,
  SANDBOX_USER_ID_CHAT_METADATA_KEY
} from '@fastgpt/global/core/ai/sandbox/constants';
import {
  AppLogErrorFilterWriteSchema,
  AppLogFeedbackTypeWriteSchema,
  AppLogSearchTypeWriteSchema
} from '@fastgpt/global/core/app/logs/type';
import { isUnselectedLogUserFilter } from '@fastgpt/global/core/app/logs/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { buildChatPublishSourceFilter } from '@fastgpt/global/core/chat/publishSource/utils';
import { DbConfigurationError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildChatSourceTypeFilter } from '../../../mongo/chatSource';
import { applyKeysetCursor, buildEqOrInFilter } from '../../../mongo/query';
import { withLocalReplicaReadOpts } from '../../../mongo/session';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  assertChatAppLogCursorSort,
  assertChatAppLogExportFilterWithoutCursor
} from '../../_shared/chat';
import {
  CHAT_CHUNK_SIZE,
  ChatAccessRecordReadSchema,
  ChatCleanupBatchSchema,
  ChatAppLogExportRowReadSchema,
  ChatAppLogRowReadSchema,
  ChatAuthCheckReadSchema,
  ChatExpiredCleanupItemReadSchema,
  ChatFailRoundGenerationGuardSchema,
  ChatGenerationStateReadSchema,
  type ChatGenerationStateDTO,
  ChatHistoryListItemReadSchema,
  ChatHistoryStatusItemReadSchema,
  ChatInitDetailReadSchema,
  ChatLogPushReadSchema,
  ChatMetadataReadSchema,
  ChatPersistRoundGuardSchema,
  ChatPublishSourceGuardReadSchema,
  ChatTitleStateReadSchema,
  ChatVariablesReadSchema,
  ChatWorkflowBuilderTaskSlotReadSchema,
  ClaimChatGenerationEpochWriteSchema,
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
  type ChatGenerationEpochGuard,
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
  type ClaimChatGenerationEpochWriteInput,
  type CompareAndSetPublishSourceWriteInput,
  type CreatePublishSourceChatWriteInput,
  type FinalizeChatRoundWriteInput,
  type SyncFeedbackFlagsWriteInput,
  type UpdateHistoryFieldsWriteInput,
  type UpdateInteractiveChatRoundWriteInput
} from '../repo.type';
import { chatMongoCollection, type ChatMongoDoc } from './schema';

const CHAT_INIT_DETAIL_PROJECTION: ProjectionType<ChatMongoDoc> = {
  _id: 1,
  chatId: 1,
  teamId: 1,
  tmbId: 1,
  sourceType: 1,
  appId: 1,
  outLinkUid: 1,
  publishSource: 1,
  source: 1,
  title: 1,
  customTitle: 1,
  hasBeenRead: 1,
  variableList: 1,
  welcomeText: 1,
  variables: 1,
  pluginInputs: 1,
  metadata: 1
};

const CHAT_AUTH_CHECK_PROJECTION: ProjectionType<ChatMongoDoc> = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  outLinkUid: 1,
  publishSource: 1,
  source: 1,
  metadata: 1
};

const CHAT_PUBLISH_SOURCE_GUARD_PROJECTION: ProjectionType<ChatMongoDoc> = {
  cleanupId: 1,
  _id: 1,
  teamId: 1,
  publishSource: 1,
  outLinkUid: 1,
  genRunId: 1,
  genEpoch: 1,
  genFinalized: 1
};

const CHAT_HISTORY_LIST_PROJECTION: ProjectionType<ChatMongoDoc> = {
  _id: 0,
  chatId: 1,
  appId: 1,
  title: 1,
  customTitle: 1,
  top: 1,
  updateTime: 1,
  hasBeenRead: 1
};

const CHAT_APP_LOG_BASE_PROJECTION = {
  _id: 1,
  chatId: 1,
  title: 1,
  customTitle: 1,
  source: 1,
  sourceName: 1,
  publishSource: 1,
  updateTime: 1,
  createTime: 1,
  errorCount: 1,
  outLinkUid: 1,
  tmbId: 1,
  'metadata.originIp': 1
} as const satisfies Record<string, 1>;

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

/** Chat 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，物理集合名保持 `chats`）。 */
export class MongoChatRepository
  extends MongoRepositoryBase<ChatMongoDoc, typeof ChatInitDetailReadSchema>
  implements ChatRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatMongoCollection,
      readSchema: ChatInitDetailReadSchema,
      runtime
    });
  }

  private buildSourceFilter({
    sourceType,
    sourceId
  }: ChatSourceScope): FilterQuery<ChatMongoDoc> | null {
    const filter = buildChatSourceTypeFilter(sourceType);
    const appId = this.tryOid(sourceId);
    return appId === null ? null : { appId, ...filter };
  }

  private mergeFilterWithOr(
    baseFilter: FilterQuery<ChatMongoDoc>,
    orBranches: FilterQuery<ChatMongoDoc>[]
  ): FilterQuery<ChatMongoDoc> {
    if (baseFilter.$or === undefined) {
      return {
        ...baseFilter,
        $or: orBranches
      };
    }

    const { $or: baseOr, $and: baseAnd, ...rest } = baseFilter;
    const existingAnd = Array.isArray(baseAnd) ? baseAnd : [];
    return {
      ...rest,
      $and: [...existingAnd, { $or: baseOr }, { $or: orBranches }]
    };
  }

  private buildOwnerAccessFilter(
    scope?: ChatOwnerAccessScope
  ): FilterQuery<ChatMongoDoc> | undefined | null {
    if (scope === undefined) {
      return undefined;
    }
    const teamOid = this.tryOid(scope.teamId);
    if (teamOid === null) {
      return null;
    }

    const filter: FilterQuery<ChatMongoDoc> = {
      teamId: teamOid
    };

    if (scope.tmbId !== undefined) {
      const tmbOid = this.tryOid(scope.tmbId);
      if (tmbOid === null) {
        return null;
      }
      filter.tmbId = tmbOid;
    }

    if (scope.outLinkUid !== undefined) {
      filter.outLinkUid = scope.outLinkUid;
    }

    return filter;
  }

  private buildHistoryScopeFilter(scope: ChatHistoryScope): FilterQuery<ChatMongoDoc> | null {
    const sourceFilter = this.buildSourceFilter({
      sourceType: scope.sourceType,
      sourceId: scope.sourceId
    });
    if (sourceFilter === null) {
      return null;
    }

    const filter: FilterQuery<ChatMongoDoc> = { ...sourceFilter };

    if (scope.teamId !== undefined) {
      const teamOid = this.tryOid(scope.teamId);
      if (teamOid === null) {
        return null;
      }
      filter.teamId = teamOid;
    }

    if (scope.tmbId !== undefined) {
      const tmbOid = this.tryOid(scope.tmbId);
      if (tmbOid === null) {
        return null;
      }
      filter.tmbId = tmbOid;
    }

    if (scope.outLinkUid !== undefined) {
      filter.outLinkUid = scope.outLinkUid;
    }

    if (scope.publishSourceType !== undefined) {
      filter['publishSource.type'] = scope.publishSourceType;
    }

    if (scope.publishSourceId !== undefined) {
      const pubOid = this.tryOid(scope.publishSourceId);
      if (pubOid === null) {
        return null;
      }
      filter['publishSource.id'] = pubOid;
    }

    if (scope.minUpdateTime !== undefined) {
      filter.updateTime = { $gte: scope.minUpdateTime };
    }

    if (scope.sources !== undefined) {
      if (scope.sources.length === 0) {
        return null;
      }
      filter.$and = [buildChatPublishSourceFilter(scope.sources)];
    }

    return filter;
  }

  private buildWorkflowBuilderOwnerFilter({
    sourceId,
    teamId,
    tmbId,
    chatId
  }: {
    sourceId: string;
    teamId: string;
    tmbId: string;
    chatId: string;
  }): FilterQuery<ChatMongoDoc> | null {
    const sourceOid = this.tryOid(sourceId);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (sourceOid === null || teamOid === null || tmbOid === null || chatId.length === 0) {
      return null;
    }

    return {
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      appId: sourceOid,
      teamId: teamOid,
      tmbId: tmbOid,
      chatId,
      deleteTime: null
    };
  }

  private buildAppLogMongoFilter(filter: ChatAppLogFilter): FilterQuery<ChatMongoDoc> | null {
    const appOid = this.tryOid(filter.appId);
    if (appOid === null) {
      return null;
    }
    const parsedFilter = AppLogFilterArgsSchema.parse({
      dateStart: filter.dateStart,
      dateEnd: filter.dateEnd,
      feedbackType: filter.feedbackType,
      errorFilter: filter.errorFilter,
      searchType: filter.searchType
    });

    if (
      isUnselectedLogUserFilter(
        filter.tmbIds ? [...filter.tmbIds] : undefined,
        filter.outLinkUids ? [...filter.outLinkUids] : undefined
      )
    ) {
      return null;
    }

    const conditions: FilterQuery<ChatMongoDoc>[] = [
      buildChatSourceTypeFilter(ChatSourceTypeEnum.app),
      // 展示字段由读模型降级。无法定位的物理键必须在 skip/limit 前排除，否则会吃掉下一页的预读行。
      {
        $expr: {
          $and: [
            { $in: [{ $type: '$chatId' }, ['string', 'missing', 'null']] },
            { $eq: [{ $type: '$updateTime' }, 'date'] }
          ]
        }
      }
    ];

    if (filter.sources !== undefined) {
      conditions.push(buildChatPublishSourceFilter(filter.sources));
    }

    const goodField = filter.unreadOnly ? 'hasUnreadGoodFeedback' : 'hasGoodFeedback';
    const badField = filter.unreadOnly ? 'hasUnreadBadFeedback' : 'hasBadFeedback';
    if (parsedFilter.feedbackType === 'has_feedback') {
      conditions.push({ $or: [{ [goodField]: true }, { [badField]: true }] });
    } else if (parsedFilter.feedbackType === 'good' || parsedFilter.feedbackType === 'bad') {
      conditions.push({ [parsedFilter.feedbackType === 'good' ? goodField : badField]: true });
    }

    if (filter.tmbIds?.length || filter.outLinkUids?.length) {
      const validTmbOids = filter.tmbIds?.length ? this.validUniqueOids(filter.tmbIds) : [];
      const users: FilterQuery<ChatMongoDoc>[] = [
        ...(validTmbOids.length > 0
          ? [
              {
                tmbId: buildEqOrInFilter(validTmbOids),
                outLinkUid: { $in: [null, ''] }
              }
            ]
          : []),
        ...(filter.outLinkUids?.length
          ? [{ outLinkUid: buildEqOrInFilter(filter.outLinkUids) }]
          : [])
      ];
      conditions.push(users.length > 0 ? { $or: users } : { _id: { $in: [] } });
    }

    if (filter.chatSearch && (parsedFilter.searchType === 'chatId' || filter.chatSearch.trim())) {
      if (parsedFilter.searchType === 'chatId') {
        conditions.push({ chatId: filter.chatSearch });
      } else {
        const regex = new RegExp(replaceRegChars(filter.chatSearch), 'i');
        conditions.push({
          $or: [
            ...(parsedFilter.searchType === 'title' ? [] : [{ chatId: regex }]),
            { title: regex },
            { customTitle: regex }
          ]
        });
      }
    }

    const baseWhere: FilterQuery<ChatMongoDoc> = {
      appId: appOid,
      updateTime: { $gte: parsedFilter.dateStart, $lte: parsedFilter.dateEnd },
      ...(parsedFilter.errorFilter === 'has_error' ? { errorCount: { $gt: 0 } } : {}),
      $and: conditions
    };

    if (filter.cursor === undefined) {
      return baseWhere;
    }

    const cursorOid = this.tryOid(filter.cursor.id);
    if (cursorOid === null || !Number.isFinite(filter.cursor.timestamp)) {
      return null;
    }
    const cursorDate = new Date(filter.cursor.timestamp);

    return {
      updateTime: { $lte: cursorDate },
      $and: [
        baseWhere,
        {
          $or: [
            { updateTime: { $lt: cursorDate } },
            { updateTime: cursorDate, _id: { $lt: cursorOid } }
          ]
        }
      ]
    };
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    const ownerFilter = this.buildOwnerAccessFilter(scope);
    if (sourceFilter === null || ownerFilter === null || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          ...ownerFilter,
          chatId
        },
        CHAT_INIT_DETAIL_PROJECTION,
        readOpts
      )
      .lean();

    if (doc === null) {
      return null;
    }
    return this.parseRow({ ...doc, sourceId: doc.appId }, ChatInitDetailReadSchema);
  }

  async findAuthCheckBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatAuthCheckDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId
        },
        CHAT_AUTH_CHECK_PROJECTION,
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatAuthCheckReadSchema) : null;
  }

  async findPublishSourceGuardBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatPublishSourceGuardDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId
        },
        CHAT_PUBLISH_SOURCE_GUARD_PROJECTION,
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatPublishSourceGuardReadSchema) : null;
  }

  async findGenerationStateBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatGenerationStateDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId
        },
        { _id: 0, genRunId: 1, genEpoch: 1, genFinalized: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatGenerationStateReadSchema) : null;
  }

  async findVariablesBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatSourceScope & { chatId?: string } & DbReadOptions): Promise<ChatVariablesDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId === undefined || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId
        },
        { _id: 1, variables: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatVariablesReadSchema) : null;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const filter: FilterQuery<ChatMongoDoc> = {
      ...sourceFilter,
      chatId,
      ...(activeOnly ? { deleteTime: null } : {})
    };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) return null;
      filter.teamId = teamOid;
    }
    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (tmbOid === null) return null;
      filter.tmbId = tmbOid;
    }

    const doc = await this.model.findOne(filter, { _id: 1, metadata: 1 }, readOpts).lean();
    return doc !== null ? this.parseRow(doc, ChatMetadataReadSchema) : null;
  }

  async findTitleStateBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatTitleStateDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId
        },
        { _id: 1, title: 1, customTitle: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatTitleStateReadSchema) : null;
  }

  async findLogPushBySourceChatId({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatRecordScope & DbReadOptions): Promise<ChatLogPushDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId
        },
        {
          _id: 1,
          chatId: 1,
          title: 1,
          tmbId: 1,
          outLinkUid: 1,
          source: 1,
          publishSource: 1
        },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatLogPushReadSchema) : null;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }

    const filter: FilterQuery<ChatMongoDoc> = {
      ...sourceFilter,
      chatId,
      ...(activeOnly ? { deleteTime: null } : {})
    };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) return false;
      filter.teamId = teamOid;
    }
    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (tmbOid === null) return false;
      filter.tmbId = tmbOid;
    }

    const doc = await this.model.findOne(filter, { _id: 1 }, readOpts).lean();
    return doc !== null;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) {
      return [];
    }

    if (chatIds !== undefined) {
      // 保留空字符串 chatId 的精确查询语义（与基线 `{ chatId: { $in: chatIds } }` 1:1 等价），仅空数组短路。
      const uniqueChatIds = Array.from(new Set(chatIds));
      if (uniqueChatIds.length === 0) {
        return [];
      }
      return this.findManyByInChunks({
        values: uniqueChatIds,
        chunkSize: CHAT_CHUNK_SIZE,
        buildFilter: (chatIdFilter) => ({
          ...sourceFilter,
          chatId: chatIdFilter
        }),
        projection: { _id: 0, chatId: 1, teamId: 1, tmbId: 1, outLinkUid: 1, cleanupId: 1 },
        readSchema: ChatAccessRecordReadSchema,
        readOpts,
        onRowError: 'strict'
      });
    }

    const docs = await this.model
      .find(
        sourceFilter,
        { _id: 0, chatId: 1, teamId: 1, tmbId: 1, outLinkUid: 1, cleanupId: 1 },
        readOpts
      )
      .lean();
    return docs.map((doc) => this.parseRow(doc, ChatAccessRecordReadSchema));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildHistoryScopeFilter(scope);
    if (scopeFilter === null) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CHAT_HISTORY_LIMIT,
      maxLimit: MAX_CHAT_HISTORY_LIMIT
    });

    const filter: FilterQuery<ChatMongoDoc> = {
      ...scopeFilter,
      deleteTime: null
    };
    if (startCreateTime !== undefined || endCreateTime !== undefined) {
      filter.createTime = {
        ...(startCreateTime !== undefined ? { $gte: startCreateTime } : {}),
        ...(endCreateTime !== undefined ? { $lte: endCreateTime } : {})
      };
    }
    const effectiveStartUpdateTime =
      scope.minUpdateTime !== undefined && startUpdateTime !== undefined
        ? scope.minUpdateTime > startUpdateTime
          ? scope.minUpdateTime
          : startUpdateTime
        : (startUpdateTime ?? scope.minUpdateTime);
    if (effectiveStartUpdateTime !== undefined || endUpdateTime !== undefined) {
      filter.updateTime = {
        ...(effectiveStartUpdateTime !== undefined ? { $gte: effectiveStartUpdateTime } : {}),
        ...(endUpdateTime !== undefined ? { $lte: endUpdateTime } : {})
      };
    }

    const [docs, total] = await this.runReadPair({
      tx,
      runFirst: () =>
        this.model
          .find(filter, CHAT_HISTORY_LIST_PROJECTION, readOpts)
          .sort({ top: -1, updateTime: -1 })
          .skip(safeOffset)
          .limit(safeLimit)
          .lean(),
      runSecond: () => this.model.countDocuments(filter, readOpts)
    });

    return {
      list: this.parseList(
        docs.map((doc) => ({ ...doc, sourceId: doc.appId })),
        ChatHistoryListItemReadSchema
      ),
      total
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildHistoryScopeFilter(scope);
    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (scopeFilter === null || uniqueChatIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: uniqueChatIds,
      chunkSize: CHAT_CHUNK_SIZE,
      buildFilter: (chatIdFilter) => ({
        ...scopeFilter,
        chatId: chatIdFilter,
        deleteTime: null
      }),
      projection: { _id: 0, chatId: 1, updateTime: 1, hasBeenRead: 1 },
      readSchema: ChatHistoryStatusItemReadSchema,
      readOpts
    });
  }

  async listActiveChatIdsByHistoryScope({
    scope,
    tx,
    useReadReplica
  }: { scope: ChatHistoryScope } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildHistoryScopeFilter(scope);
    if (scopeFilter === null) {
      return [];
    }

    const docs = await this.model
      .find({ ...scopeFilter, deleteTime: null }, { _id: 0, chatId: 1 }, readOpts)
      .lean();

    return docs
      .map((doc) => doc.chatId)
      .filter((chatId): chatId is string => typeof chatId === 'string');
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
    const txOpts = this.txOpts(tx);
    const scopeFilter = this.buildHistoryScopeFilter(scope);
    if (scopeFilter === null) {
      return 0;
    }
    const resolvedDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();

    if (chatId !== undefined) {
      if (chatId.length === 0) {
        return 0;
      }
      const res = await this.model.updateOne(
        { ...scopeFilter, chatId },
        { $set: { deleteTime: resolvedDeleteTime } },
        txOpts
      );
      return res.matchedCount ?? 0;
    }

    if (chatIds !== undefined) {
      // 保留空字符串 chatId 的精确匹配，与基线 `{ chatId: { $in: chatIds } }` 等价，仅空数组返回 0。
      const uniqueChatIds = Array.from(new Set(chatIds));
      if (uniqueChatIds.length === 0) {
        return 0;
      }
      let matchedCount = 0;
      for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_CHUNK_SIZE)) {
        const res = await this.model.updateMany(
          { ...scopeFilter, chatId: buildEqOrInFilter(chunk) },
          { $set: { deleteTime: resolvedDeleteTime } },
          txOpts
        );
        matchedCount += res.matchedCount ?? 0;
      }
      return matchedCount;
    }

    const res = await this.model.updateMany(
      scopeFilter,
      { $set: { deleteTime: resolvedDeleteTime } },
      txOpts
    );
    return res.matchedCount ?? 0;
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
    const txOpts = this.txOpts(tx);
    const parsed = UpdateHistoryFieldsWriteSchema.parse(data);
    const scopeFilter = this.buildHistoryScopeFilter(scope);
    if (scopeFilter === null || chatId.length === 0) {
      return false;
    }

    const updateSet = omitUndefinedFields({
      updateTime: parsed.updateTime,
      title: parsed.title,
      customTitle: parsed.customTitle,
      top: parsed.top
    });

    const res = await this.model.updateOne(
      { ...scopeFilter, chatId },
      { $set: updateSet },
      { ...txOpts, ignoreUndefined: true }
    );
    return (res.matchedCount ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // 对话生命周期写入
  // ---------------------------------------------------------------------------

  async createPublishSourceChat({
    data,
    tx
  }: { data: CreatePublishSourceChatWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = CreatePublishSourceChatWriteSchema.parse(data);
    const publishSourceDoc = {
      type: parsed.publishSource.type,
      ...(parsed.publishSource.id !== undefined ? { id: this.oid(parsed.publishSource.id) } : {})
    };

    const initialMetadata: Record<string, unknown> = {
      ...(parsed.appSandboxEnabled !== undefined
        ? { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: parsed.appSandboxEnabled }
        : {}),
      ...(parsed.sandboxUserId !== undefined
        ? { [SANDBOX_USER_ID_CHAT_METADATA_KEY]: parsed.sandboxUserId }
        : {})
    };
    const docToCreate: Record<string, unknown> = {
      sourceType: parsed.sourceType,
      appId: this.oid(parsed.sourceId),
      chatId: parsed.chatId,
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      publishSource: publishSourceDoc,
      source: parsed.source,
      ...(parsed.sourceName !== undefined ? { sourceName: parsed.sourceName } : {}),
      ...(parsed.outLinkUid !== undefined ? { outLinkUid: parsed.outLinkUid } : {}),
      ...(Object.keys(initialMetadata).length > 0 ? { metadata: initialMetadata } : {}),
      ...(parsed.genRunId !== undefined
        ? { genRunId: parsed.genRunId, genEpoch: 0, genFinalized: false }
        : {}),
      createTime: parsed.now,
      updateTime: parsed.now,
      hasBeenRead: false
    };

    await this.withUniqueConflict(() => this.model.create([docToCreate], txOpts), {
      constraint: 'sourceType_appId_chatId'
    });
  }

  async compareAndSetPublishSource({
    data,
    tx
  }: { data: CompareAndSetPublishSourceWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = CompareAndSetPublishSourceWriteSchema.parse(data);

    const filter: FilterQuery<ChatMongoDoc> = {
      _id: this.oid(parsed.id),
      cleanupId: { $exists: false },
      teamId: this.oid(parsed.teamId)
    };

    if (parsed.guardMode === 'publishSourceAndUser') {
      const expectedId = parsed.expectedPublishSource?.id;
      filter['publishSource.type'] = parsed.expectedPublishSource?.type ?? null;
      filter['publishSource.id'] =
        expectedId !== undefined ? (this.tryOid(expectedId) ?? expectedId) : null;
      filter.outLinkUid = parsed.expectedOutLinkUid ?? null;
    } else if (parsed.guardMode === 'userOnly') {
      filter.outLinkUid = parsed.expectedOutLinkUid ?? null;
    }

    if (parsed.genRunId !== undefined && parsed.expectedGeneration !== undefined) {
      filter.genRunId = parsed.expectedGeneration.genRunId ?? null;
      if (parsed.expectedGeneration.genEpoch !== undefined) {
        filter.genEpoch = parsed.expectedGeneration.genEpoch;
      }
      filter.genFinalized =
        parsed.expectedGeneration.genFinalized !== undefined
          ? parsed.expectedGeneration.genFinalized
          : { $ne: false };
    }

    const publishSourceDoc = {
      type: parsed.publishSource.type,
      ...(parsed.publishSource.id !== undefined ? { id: this.oid(parsed.publishSource.id) } : {})
    };

    const unsetKeys = [
      ...(parsed.sourceName === undefined ? ['sourceName'] : []),
      ...(parsed.outLinkUid === undefined ? ['outLinkUid'] : [])
    ];
    const hasSandboxUserId = parsed.sandboxUserId !== undefined;
    const lit = (value: string) => (hasSandboxUserId ? { $literal: value } : value);
    const setFields: Record<string, unknown> = {
      sourceType: parsed.sourceType,
      appId: this.oid(parsed.sourceId),
      chatId: lit(parsed.chatId),
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      publishSource: hasSandboxUserId ? { $literal: publishSourceDoc } : publishSourceDoc,
      source: parsed.source,
      ...(parsed.sourceName !== undefined ? { sourceName: lit(parsed.sourceName) } : {}),
      ...(parsed.outLinkUid !== undefined ? { outLinkUid: lit(parsed.outLinkUid) } : {}),
      updateTime: parsed.now,
      hasBeenRead: false,
      ...(parsed.genRunId !== undefined
        ? { genRunId: lit(parsed.genRunId), genEpoch: 0, genFinalized: false }
        : {})
    };
    const existing = `$metadata.${SANDBOX_USER_ID_CHAT_METADATA_KEY}`;
    const update = hasSandboxUserId
      ? [
          {
            $set: {
              ...setFields,
              metadata: {
                $mergeObjects: [
                  { $cond: [{ $eq: [{ $type: '$metadata' }, 'object'] }, '$metadata', {}] },
                  {
                    [SANDBOX_USER_ID_CHAT_METADATA_KEY]: {
                      $cond: [
                        {
                          $and: [{ $eq: [{ $type: existing }, 'string'] }, { $ne: [existing, ''] }]
                        },
                        existing,
                        { $literal: parsed.sandboxUserId }
                      ]
                    },
                    ...(parsed.appSandboxEnabled !== undefined
                      ? { [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: parsed.appSandboxEnabled }
                      : {})
                  }
                ]
              }
            }
          },
          ...(unsetKeys.length > 0 ? [{ $unset: unsetKeys }] : [])
        ]
      : {
          $set: {
            ...setFields,
            ...(parsed.appSandboxEnabled !== undefined
              ? { [`metadata.${APP_SANDBOX_ENABLED_CHAT_METADATA_KEY}`]: parsed.appSandboxEnabled }
              : {})
          },
          ...(unsetKeys.length > 0
            ? { $unset: Object.fromEntries(unsetKeys.map((key) => [key, ''])) }
            : {})
        };

    const res = await this.withUniqueConflict(() =>
      this.model.updateOne(filter, update, { ...txOpts, ignoreUndefined: true })
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async claimGenerationEpoch({
    data,
    tx
  }: { data: ClaimChatGenerationEpochWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = ClaimChatGenerationEpochWriteSchema.parse(data);
    const sourceFilter = this.buildSourceFilter({
      sourceType: parsed.sourceType,
      sourceId: parsed.sourceId
    });
    if (sourceFilter === null) {
      return false;
    }

    const baseFilter: FilterQuery<ChatMongoDoc> = {
      ...sourceFilter,
      chatId: parsed.chatId
    };
    // 原子推进代次：严格匹配由 preChatRound 预锚定的本轮 genRunId 且未终态收口（genFinalized != true）且 genEpoch 严格递增。
    const epochBranches: FilterQuery<ChatMongoDoc>[] = [
      {
        genRunId: parsed.genRunId,
        genFinalized: { $ne: true },
        genEpoch: { $lt: parsed.genEpoch }
      },
      {
        genRunId: parsed.genRunId,
        genFinalized: { $ne: true },
        genEpoch: null
      }
    ];

    const res = await this.model.updateOne(
      this.mergeFilterWithOr(baseFilter, epochBranches),
      {
        $set: {
          genRunId: parsed.genRunId,
          genEpoch: parsed.genEpoch,
          genFinalized: false
        }
      },
      txOpts
    );
    return (res.modifiedCount ?? 0) === 1;
  }

  async finalizeRound({
    data,
    tx
  }: { data: FinalizeChatRoundWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = FinalizeChatRoundWriteSchema.parse(data);
    const sourceFilter = this.buildSourceFilter({
      sourceType: parsed.sourceType,
      sourceId: parsed.sourceId
    });
    if (sourceFilter === null) {
      return false;
    }

    const guard = parsed.generationGuard;
    const setFields = omitUndefinedFields({
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      sourceType: parsed.sourceType,
      appId: this.oid(parsed.sourceId),
      appVersionId: parsed.appVersionId !== undefined ? this.oid(parsed.appVersionId) : undefined,
      chatId: parsed.chatId,
      variableList: parsed.variableList,
      welcomeText: parsed.welcomeText,
      variables: parsed.variables,
      pluginInputs: parsed.pluginInputs,
      outLinkUid: parsed.outLinkUid,
      metadata: parsed.metadata,
      updateTime: parsed.updateTime,
      hasBeenRead: false,
      genFinalized: true
    });

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId: parsed.chatId,
        cleanupId: { $exists: false },
        ...(guard !== undefined
          ? { genRunId: guard.genRunId, genEpoch: guard.genEpoch, genFinalized: { $ne: true } }
          : {})
      },
      {
        $set: setFields,
        $inc: {
          'summary.llmInputTokens': parsed.llmInputTokensDelta,
          'summary.llmOutputTokens': parsed.llmOutputTokensDelta,
          ...(parsed.errorCountDelta > 0 ? { errorCount: parsed.errorCountDelta } : {})
        }
      },
      { ...txOpts, ignoreUndefined: true }
    );
    return guard !== undefined ? (res.modifiedCount ?? 0) === 1 : (res.matchedCount ?? 0) > 0;
  }

  async updateInteractiveRound({
    data,
    tx
  }: { data: UpdateInteractiveChatRoundWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateInteractiveChatRoundWriteSchema.parse(data);
    const sourceFilter = this.buildSourceFilter({
      sourceType: parsed.sourceType,
      sourceId: parsed.sourceId
    });
    if (sourceFilter === null) {
      return false;
    }

    const guard = parsed.generationGuard;
    const setFields = omitUndefinedFields({
      variables: parsed.variables,
      updateTime: parsed.updateTime,
      ...(parsed.appSandboxEnabled !== undefined
        ? { [`metadata.${APP_SANDBOX_ENABLED_CHAT_METADATA_KEY}`]: parsed.appSandboxEnabled }
        : {}),
      genFinalized: true
    });

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId: parsed.chatId,
        cleanupId: { $exists: false },
        ...(guard !== undefined
          ? { genRunId: guard.genRunId, genEpoch: guard.genEpoch, genFinalized: { $ne: true } }
          : {})
      },
      {
        $set: setFields,
        $inc: {
          'summary.llmInputTokens': parsed.llmInputTokensDelta,
          'summary.llmOutputTokens': parsed.llmOutputTokensDelta,
          ...(parsed.errorCountDelta > 0 ? { errorCount: parsed.errorCountDelta } : {})
        }
      },
      { ...txOpts, ignoreUndefined: true }
    );
    return guard !== undefined ? (res.modifiedCount ?? 0) === 1 : (res.matchedCount ?? 0) > 0;
  }

  async markRoundFailed({
    sourceType,
    sourceId,
    chatId,
    updateTime,
    generationGuard,
    fenceRunId,
    metadataPatch,
    tx
  }: ChatRecordScope & {
    updateTime?: Date;
    generationGuard?: ChatGenerationEpochGuard;
    fenceRunId?: string;
    metadataPatch?: Record<string, unknown>;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }
    const resolvedTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const guard =
      generationGuard !== undefined
        ? ChatFailRoundGenerationGuardSchema.parse(generationGuard)
        : undefined;

    const metadataSetFields: Record<string, unknown> = {};
    if (metadataPatch !== undefined) {
      for (const [key, value] of Object.entries(metadataPatch)) {
        if (value === undefined) continue;
        if (!TASK_HASH_KEY_RE.test(key)) {
          throw new RangeError(`Invalid chat metadataPatch key: ${key}`);
        }
        metadataSetFields[`metadata.${key}`] = value;
      }
    }

    const strictCas = guard !== undefined || fenceRunId !== undefined;
    const baseFilter: FilterQuery<ChatMongoDoc> = {
      ...sourceFilter,
      chatId,
      cleanupId: { $exists: false }
    };
    const finalFilter: FilterQuery<ChatMongoDoc> =
      guard !== undefined
        ? {
            ...baseFilter,
            genRunId: guard.genRunId,
            genEpoch: guard.genEpoch,
            genFinalized: { $ne: true }
          }
        : fenceRunId !== undefined
          ? this.mergeFilterWithOr(baseFilter, [
              { genRunId: fenceRunId, genFinalized: { $ne: true } },
              { genRunId: null }
            ])
          : baseFilter;

    const res = await this.model.updateOne(
      finalFilter,
      {
        $set: {
          updateTime: resolvedTime,
          hasBeenRead: false,
          genFinalized: true,
          ...(guard === undefined && fenceRunId !== undefined ? { genRunId: fenceRunId } : {}),
          ...metadataSetFields
        }
      },
      txOpts
    );
    return strictCas ? (res.modifiedCount ?? 0) === 1 : (res.matchedCount ?? 0) > 0;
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
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    const ownerFilter = this.buildOwnerAccessFilter(scope);
    if (sourceFilter === null || ownerFilter === null || chatId.length === 0) {
      return false;
    }
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : undefined;

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        ...ownerFilter,
        chatId
      },
      {
        $set: {
          hasBeenRead: true,
          ...(resolvedUpdateTime !== undefined ? { updateTime: resolvedUpdateTime } : {})
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateGeneratedTitle({
    sourceType,
    sourceId,
    chatId,
    title,
    tx
  }: ChatRecordScope & { title: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId
      },
      {
        $set: { title }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0 && (res.modifiedCount ?? 0) > 0;
  }

  async lockForFeedbackUpdate({
    sourceType,
    sourceId,
    chatId,
    tx
  }: ChatRecordScope & { tx: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }
    const res = await this.model.updateOne(
      { ...sourceFilter, chatId },
      { $inc: { __v: 1 } },
      { ...txOpts, strict: false }
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async touchActiveRoundForPersist({
    sourceType,
    sourceId,
    chatId,
    generationGuard,
    tx
  }: Parameters<NonNullable<ChatRepository['touchActiveRoundForPersist']>>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'ChatRepository.touchActiveRoundForPersist requires an active transaction'
      );
    }
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }
    const guard =
      generationGuard !== undefined
        ? ChatPersistRoundGuardSchema.parse(generationGuard)
        : undefined;
    const now = new Date();
    // 严格推进既有 updateTime 至少 1ms（兼容 Mongo 4.4+ 的 $add），保证 WiredTiger 真实落写锁并触发并发 WriteConflict。
    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId,
        cleanupId: { $exists: false },
        ...(guard !== undefined
          ? {
              genRunId: guard.genRunId,
              ...(guard.genEpoch !== undefined ? { genEpoch: guard.genEpoch } : {}),
              genFinalized: { $ne: true }
            }
          : {})
      },
      [
        {
          $set: {
            updateTime: {
              $cond: [
                {
                  $and: [
                    { $eq: [{ $type: '$updateTime' }, 'date'] },
                    { $gte: ['$updateTime', now] }
                  ]
                },
                { $add: ['$updateTime', 1] },
                now
              ]
            }
          }
        }
      ],
      txOpts
    );
    return (res.modifiedCount ?? 0) === 1;
  }

  async syncFeedbackFlags({
    sourceType,
    sourceId,
    chatId,
    flags,
    tx
  }: ChatRecordScope & { flags: SyncFeedbackFlagsWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedFlags = SyncFeedbackFlagsWriteSchema.parse(flags);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }

    const setObj: Record<string, true> = {};
    const unsetObj: Record<string, ''> = {};

    const flagEntries: Array<[keyof typeof parsedFlags, boolean]> = [
      ['hasGoodFeedback', parsedFlags.hasGoodFeedback],
      ['hasBadFeedback', parsedFlags.hasBadFeedback],
      ['hasUnreadGoodFeedback', parsedFlags.hasUnreadGoodFeedback],
      ['hasUnreadBadFeedback', parsedFlags.hasUnreadBadFeedback]
    ];
    for (const [key, enabled] of flagEntries) {
      if (enabled) {
        setObj[key] = true;
      } else {
        unsetObj[key] = '';
      }
    }

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId
      },
      {
        ...(Object.keys(setObj).length > 0 ? { $set: setObj } : {}),
        ...(Object.keys(unsetObj).length > 0 ? { $unset: unsetObj } : {})
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async reassignChatId({
    sourceType,
    sourceId,
    fromChatId,
    toChatId,
    tx
  }: ChatSourceScope & { fromChatId: string; toChatId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || fromChatId.length === 0 || toChatId.length === 0) {
      return 0;
    }

    const res = await this.withUniqueConflict(
      () =>
        this.model.updateOne(
          {
            ...sourceFilter,
            chatId: fromChatId
          },
          {
            $set: { chatId: toChatId }
          },
          txOpts
        ),
      { constraint: 'sourceType_appId_chatId' }
    );
    return res.modifiedCount ?? 0;
  }

  async markCleanupBatch(params: Parameters<ChatRepository['markCleanupBatch']>[0]) {
    const txOpts = this.txOpts(params.tx);
    const source = this.buildSourceFilter(params);
    const owner = this.buildOwnerAccessFilter(params.scope);
    if (!source || owner === null || !params.chatIds.length) return 0;
    const { cleanupId } = ChatCleanupBatchSchema.parse(params);
    const result = await this.model.updateMany(
      { ...source, ...owner, chatId: { $in: params.chatIds }, cleanupId: { $exists: false } },
      { $set: { cleanupId }, $currentDate: { deleteTime: true } },
      txOpts
    );
    return result.matchedCount;
  }

  async listCleanupBatch(params: Parameters<ChatRepository['listCleanupBatch']>[0]) {
    const readOpts = this.readOpts({ tx: params.tx, forcePrimary: true });
    const source = this.buildSourceFilter(params);
    if (!source) return [];
    const { cleanupId } = ChatCleanupBatchSchema.parse(params);
    const rows = await this.model
      .find(
        { ...source, cleanupId },
        { _id: 0, chatId: 1, teamId: 1, tmbId: 1, outLinkUid: 1 },
        readOpts
      )
      .lean();
    return rows.map((row) => this.parseRow(row, ChatAccessRecordReadSchema));
  }

  async *iteratePendingCleanups(staleAfterMs: number) {
    const readOpts = this.readOpts({ forcePrimary: true });
    // 与首批写入的 $currentDate 同用数据库时钟，避免两台实例的本地时钟偏差。
    const before = new Date((await this.getServerTime()).getTime() - staleAfterMs);
    const cursor = this.model
      .find(
        { cleanupId: { $exists: true }, deleteTime: { $lte: before } },
        { _id: 0, cleanupId: 1, sourceType: 1, appId: 1 },
        readOpts
      )
      .sort({ cleanupId: 1 })
      .lean()
      .cursor({ batchSize: 100 });
    // 同组父记录在索引中相邻。补偿只传批次身份，进入事务后重新获取仍在清理的会话。
    let previous: string | undefined;
    for await (const row of this.iterateRows(
      cursor,
      ChatCleanupBatchSchema.omit({ sourceId: true }).extend({
        appId: ChatCleanupBatchSchema.shape.sourceId
      })
    )) {
      if (row.cleanupId === previous) continue;
      previous = row.cleanupId;
      yield { cleanupId: row.cleanupId, sourceType: row.sourceType, sourceId: row.appId };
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
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    const ownerFilter = this.buildOwnerAccessFilter(scope);
    if (sourceFilter === null || ownerFilter === null) {
      return 0;
    }

    const baseFilter: FilterQuery<ChatMongoDoc> = {
      ...sourceFilter,
      ...ownerFilter
    };

    if (limit !== undefined) {
      return this.deleteManyPage({
        filter: { ...baseFilter, ...(chatIds ? { chatId: { $in: [...chatIds] } } : {}) },
        limit,
        txOpts
      });
    }
    if (chatIds === undefined) {
      return this.deleteManyCount(baseFilter, txOpts);
    }

    // 保留空字符串 chatId 的精确匹配，使 Pro 过期清理等调用方与基线 `{ chatId: { $in: batchChatIds } }` 等价，仅空数组返回 0。
    const uniqueChatIds = Array.from(new Set(chatIds));
    if (uniqueChatIds.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: uniqueChatIds,
      chunkSize: CHAT_CHUNK_SIZE,
      buildFilter: (chatIdFilter) => ({
        ...baseFilter,
        chatId: chatIdFilter
      }),
      txOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    assertChatAppLogCursorSort(filter, sort);
    const mongoFilter = this.buildAppLogMongoFilter(filter);
    if (mongoFilter === null) {
      return [];
    }

    const safeSkip = clampQueryOffset(skip);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_APP_LOG_PAGE_LIMIT,
      maxLimit: MAX_APP_LOG_PAGE_LIMIT
    });
    const resolvedSort: Record<string, 1 | -1> = {
      updateTime: sort.updateTime ?? -1,
      ...(sort._id !== undefined ? { _id: sort._id } : {})
    };

    const docs = await this.model
      .find(
        mongoFilter,
        {
          ...CHAT_APP_LOG_BASE_PROJECTION,
          appVersionId: 1
        },
        withLocalReplicaReadOpts(readOpts, useReadReplica)
      )
      .sort(resolvedSort)
      .skip(safeSkip)
      .limit(safeLimit)
      .lean();

    return this.parseList(
      docs.map((doc) => ({
        ...doc,
        originIp: isPlainRecord(doc.metadata) ? doc.metadata.originIp : undefined
      })),
      ChatAppLogRowReadSchema
    );
  }

  async countAppLogs({
    filter,
    tx,
    useReadReplica = true
  }: { filter: ChatAppLogFilter } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const mongoFilter = this.buildAppLogMongoFilter(filter);
    if (mongoFilter === null) {
      return 0;
    }

    return this.model.countDocuments(
      mongoFilter,
      withLocalReplicaReadOpts(readOpts, useReadReplica)
    );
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    assertChatAppLogExportFilterWithoutCursor(filter);
    const mongoFilter = this.buildAppLogMongoFilter(filter);
    if (mongoFilter === null) {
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

    const cursor = this.model
      .find(
        mongoFilter,
        {
          ...CHAT_APP_LOG_BASE_PROJECTION,
          ...(needVariables ? { variables: 1 } : {}),
          ...(needVersionName ? { appVersionId: 1 } : {})
        },
        {
          ...withLocalReplicaReadOpts(readOpts, useReadReplica),
          // 反馈等筛选索引缺少 _id，导出必须按现有游标索引顺序流式读取，避免阻塞排序。
          hint: { appId: 1, updateTime: -1, _id: -1 }
        }
      )
      .sort({ updateTime: -1, _id: -1 })
      .limit(safeLimit)
      .lean()
      .cursor({ batchSize: safeBatchSize });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await cursor.close();
    };

    const parseList = (rows: readonly unknown[]) =>
      this.parseList(rows, ChatAppLogExportRowReadSchema);

    return {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const rawDoc of cursor) {
            const parsed = parseList([rawDoc]);
            if (parsed[0] !== undefined) {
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const safeHashKey = taskHashKey !== undefined ? assertValidTaskHashKey(taskHashKey) : undefined;
    const ownerFilter = this.buildWorkflowBuilderOwnerFilter({ sourceId, teamId, tmbId, chatId });
    if (ownerFilter === null) {
      return null;
    }

    const projection: ProjectionType<ChatMongoDoc> = {
      _id: 0,
      'metadata.workflowBuilderTask': 1,
      ...(safeHashKey !== undefined ? { [`metadata.workflowBuilderTasks.${safeHashKey}`]: 1 } : {})
    };

    const doc = await this.model.findOne(ownerFilter, projection, readOpts).lean();
    if (doc === null) {
      return null;
    }

    const metadata = isPlainRecord(doc.metadata) ? doc.metadata : undefined;
    const currentTask = metadata?.workflowBuilderTask;
    const taskByKey =
      safeHashKey !== undefined && metadata && isPlainRecord(metadata.workflowBuilderTasks)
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
    const txOpts = this.txOpts(tx);
    const safeHashKey = assertValidTaskHashKey(taskHashKey);
    const ownerFilter = this.buildWorkflowBuilderOwnerFilter({ sourceId, teamId, tmbId, chatId });
    if (ownerFilter === null) {
      return false;
    }

    const path = `metadata.workflowBuilderTasks.${safeHashKey}`;
    const filter: FilterQuery<ChatMongoDoc> =
      expectedTask !== undefined
        ? this.mergeFilterWithOr(ownerFilter, [
            { [path]: expectedTask },
            { [path]: { $exists: false }, 'metadata.workflowBuilderTask': expectedTask }
          ])
        : {
            ...ownerFilter,
            [path]: { $exists: false },
            'metadata.workflowBuilderTask.taskId': { $ne: task.taskId }
          };

    const res = await this.model.updateOne(
      filter,
      {
        $set: {
          'metadata.workflowBuilderTask': task,
          [path]: task
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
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
    const txOpts = this.txOpts(tx);
    const ownerFilter = this.buildWorkflowBuilderOwnerFilter({ sourceId, teamId, tmbId, chatId });
    if (ownerFilter === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        ...ownerFilter,
        'metadata.workflowBuilderTask': expectedTask
      },
      { $unset: { 'metadata.workflowBuilderTask': 1 } },
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async listTeamIdsUpdatedBefore({
    before,
    tx,
    useReadReplica
  }: { before: Date } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedBefore = PersistedDateSchema.parse(before);
    const rawTeamIds = await this.model.distinct(
      'teamId',
      { updateTime: { $lte: parsedBefore } },
      readOpts
    );

    return dedupeNonEmptyStrings(
      rawTeamIds.map((id) => (id === null || id === undefined ? '' : String(id)))
    );
  }

  /** 仅把和扫描快照一致且逻辑键唯一的记录交给同一事务的删除流程。 */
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
    const readOpts = this.readOpts({ tx });
    const appId = this.tryOid(sourceId);
    const team = this.tryOid(teamId);
    if (!team || !appId || candidates.length === 0) return [];

    // 先按子表共享的逻辑键判重，再校验团队和过期时间。提前过滤近期行或其他团队会漏掉冲突。
    // aggregate 不会将字符串 appId 自动转成 ObjectId，能识别同值异型的历史记录。
    const rows = await this.model
      .aggregate(
        [
          {
            $match: {
              chatId: { $in: candidates.map((row) => row.chatId) },
              sourceType:
                sourceType === ChatSourceTypeEnum.app ? { $in: [null, sourceType] } : sourceType,
              $expr: {
                $eq: [
                  { $convert: { input: '$appId', to: 'objectId', onError: null, onNull: null } },
                  appId
                ]
              }
            }
          },
          {
            $project: {
              _id: 1,
              teamId: 1,
              appId: 1,
              sourceType: 1,
              chatId: 1,
              updateTime: 1,
              cleanupId: 1,
              tmbId: 1,
              outLinkUid: 1
            }
          },
          { $group: { _id: '$chatId', count: { $sum: 1 }, row: { $first: '$$ROOT' } } },
          { $match: { count: 1 } },
          { $replaceRoot: { newRoot: '$row' } },
          {
            $match: {
              teamId: team,
              appId,
              ...buildChatSourceTypeFilter(sourceType),
              cleanupId: { $exists: false },
              updateTime: { $lt: before }
            }
          }
        ],
        readOpts
      )
      .exec();
    const expected = new Map(candidates.map((item) => [item._id, item]));
    return this.parseList(
      rows.map((row) => ({ ...row, sourceId: row.appId })),
      ChatExpiredCleanupItemReadSchema
    ).filter((row) => {
      const candidate = expected.get(row._id);
      return (
        candidate?.chatId === row.chatId &&
        candidate.sourceId === row.sourceId &&
        candidate.sourceType === row.sourceType &&
        candidate.updateTime.getTime() === row.updateTime.getTime()
      );
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedBefore = PersistedDateSchema.parse(before);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EXPIRED_CHAT_CLEANUP_LIMIT,
      maxLimit: MAX_EXPIRED_CHAT_CLEANUP_LIMIT
    });

    const filter = applyKeysetCursor({
      filter: {
        teamId: teamOid,
        updateTime: { $lt: parsedBefore },
        cleanupId: { $exists: false },
        // 仅扫描可被精确清理的 BSON 键。按原始时间和 _id 前进，冲突行留给下轮处理。
        $expr: {
          $and: [
            { $eq: [{ $type: '$_id' }, 'objectId'] },
            { $in: [{ $type: '$sourceType' }, ['missing', 'string']] },
            { $eq: [{ $type: '$appId' }, 'objectId'] },
            { $eq: [{ $type: '$chatId' }, 'string'] },
            { $eq: [{ $type: '$updateTime' }, 'date'] }
          ]
        },
        // 在 limit 前排除没有可删除来源的会话，否则会反复扫描同一批，甚至误删同 ID 的 App 子表。
        $or: [
          { sourceType: { $exists: false } },
          { sourceType: { $in: Object.values(ChatSourceTypeEnum) } }
        ]
      },
      cursor: after
        ? { id: after._id, sortField: 'updateTime', sortValue: after.updateTime }
        : undefined,
      direction: 'desc'
    });

    const docs = await this.model
      .find(
        filter,
        {
          _id: 1,
          updateTime: 1,
          appId: 1,
          sourceType: 1,
          chatId: 1
        },
        readOpts
      )
      .sort({ updateTime: -1, _id: -1 })
      .limit(safeLimit)
      .lean();

    return this.parseList(
      docs.map((doc) => ({ ...doc, sourceId: doc.appId })),
      ChatExpiredCleanupItemReadSchema
    );
  }
}
