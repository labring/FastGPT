import type { FilterQuery, PipelineStage, ProjectionType, Types } from 'mongoose';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getNanoid, replaceRegChars } from '@fastgpt/global/common/string/tools';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { AdminFbkSchema, type AdminFbkType } from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import {
  WorkflowBuilderVersionSchema,
  type WorkflowBuilderVersion
} from '@fastgpt/global/core/workflow/builder/type';
import type { InteractiveCardStatus } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildChatSourceTypeFilter } from '../../../mongo/chatSource';
import { buildEqOrInFilter, normalizeMongoNumericFields } from '../../../mongo/query';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import { dedupeNonEmptyStrings, omitUndefinedFields, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CHAT_ITEM_CHUNK_SIZE,
  ChatItemAppLogExportStatsRowSchema,
  ChatItemAppLogPageStatsRowSchema,
  ChatItemDataIdReadSchema,
  ChatItemFeedbackFilterTypeSchema,
  ChatItemFeedbackStatsReadSchema,
  ChatItemIdReadSchema,
  ChatItemInlineResponseReadModeSchema,
  ChatItemInlineResponseReadSchema,
  ChatItemInteractiveEntryPatchSchema,
  ChatItemInteractiveTailReadSchema,
  ChatItemInteractiveUpdateReadSchema,
  ChatItemLogPushReadSchema,
  ChatItemProjectedReadSchema,
  ChatItemReadSchema,
  ChatItemRefReadSchema,
  ChatItemRoleSchema,
  ChatItemSelectableFieldSchema,
  ChatItemTimeReadSchema,
  ChatItemUserFeedbackReadSchema,
  ChatItemValueReadSchema,
  ChatItemWorkflowBuilderVersionItemReadSchema,
  CreateChatItemWriteSchema,
  FinalizeChatItemWriteSchema,
  UpdateInteractiveCardStatusWriteSchema,
  UpdateInteractiveChatItemWriteSchema,
  UpdateUserFeedbackWriteSchema,
  type ChatItemAppLogExportStatsDTO,
  type ChatItemAppLogPageStatsDTO,
  type ChatItemChatScope,
  type ChatItemFeedbackFilterType,
  type ChatItemFeedbackStatsDTO,
  type ChatItemIdRange,
  type ChatItemInlineResponseDTO,
  type ChatItemInlineResponseReadMode,
  type ChatItemInteractiveEntryPatch,
  type ChatItemInteractiveTailDTO,
  type ChatItemInteractiveUpdateDTO,
  type ChatItemLogPushDTO,
  type ChatItemOwnerFilter,
  type ChatItemProjectedDTO,
  type ChatItemRefDTO,
  type ChatItemRepository,
  type ChatItemSelectableField,
  type ChatItemSourceScope,
  type ChatItemTimeDTO,
  type ChatItemUserFeedbackDTO,
  type ChatItemValueDTO,
  type ChatItemWorkflowBuilderVersionItemDTO,
  type CreateChatItemWriteInput,
  type FinalizeChatItemWriteInput,
  type UpdateInteractiveChatItemWriteInput
} from '../repo.type';
import { chatItemMongoCollection, type ChatItemMongoDoc } from './schema';

const DEFAULT_CITED_COLLECTION_WINDOW_LIMIT = 50;

const NonNegativeIntSchema = z.number().int().nonnegative();
const VALID_CHAT_ITEM_ROLES = Object.values(ChatRoleEnum);

/**
 * 历史内联 `chatitems.responseData` 的引文鉴权窄投影：
 * 在数据库侧剔除顶层节点的 `historyPreview`、`toolRes`、`retrievalResults` 等大字段；
 * 兼容子响应数组在投影层整体保留以支持任意嵌套深度，并在读取边界由 `parseInlineResponseNodes` 递归收窄。
 */
const CHAT_ITEM_INLINE_QUOTE_AUTH_PROJECTION: ProjectionType<ChatItemMongoDoc> = {
  _id: 1,
  dataId: 1,
  obj: 1,
  'responseData.id': 1,
  'responseData.parentId': 1,
  'responseData.moduleType': 1,
  'responseData.quoteList.id': 1,
  'responseData.quoteList.collectionId': 1,
  ...Object.fromEntries(
    childrenResponseFields.map((field) => [`responseData.${field}`, 1] as const)
  )
};

/**
 * 历史消息可读性过滤条件（与 `ChatItemProjectedReadSchema` 对 `obj` / `value` 的读契约及完整消息外壳校验 1:1 对齐）：
 * - `obj` 须为标量合法角色字符串（`Human` / `AI` / `System`）；
 * - `value` 须为数组。
 * 统一用于 `listByChat`、`countByChat` 与 `existsInIdDirection`，确保分页 `offset`、`limit`、`total` 与 `hasMore*`
 * 基于同一可读消息集合计算，避免偏移分页跨页重复、游标探针被坏行截断及 `total` 虚高。
 */
const READABLE_CHAT_ITEM_EXPR = {
  $expr: {
    $and: [
      { $eq: [{ $type: '$obj' }, 'string'] },
      { $in: ['$obj', { $literal: VALID_CHAT_ITEM_ROLES }] },
      { $eq: [{ $type: '$value' }, 'array'] }
    ]
  }
} as const;

/** 安全合并已有过滤条件（可能含 `app` 来源 `$or`）与新增 `$or` 分支，保留顶层索引前缀字段。 */
const mergeFilterWithOr = (
  baseFilter: FilterQuery<ChatItemMongoDoc>,
  orBranches: FilterQuery<ChatItemMongoDoc>[]
): FilterQuery<ChatItemMongoDoc> => {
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
};

const buildSelectableProjection = (
  fields?: readonly ChatItemSelectableField[]
): ProjectionType<ChatItemMongoDoc> => {
  const projection: Record<string, 1> = { _id: 1 };
  if (fields === undefined) {
    return projection;
  }
  for (const field of fields) {
    const validField = ChatItemSelectableFieldSchema.parse(field);
    projection[validField] = 1;
  }
  return projection;
};

/** 列表与导出共用的 AI 响应耗时统计 `$group` 字段（与基线聚合表达式 1:1 对齐）。 */
const CHAT_ITEM_RESPONSE_TIME_GROUP_FIELDS = {
  totalResponseTime: {
    $sum: {
      $cond: [{ $eq: ['$obj', ChatRoleEnum.AI] }, { $ifNull: ['$durationSeconds', 0] }, 0]
    }
  },
  aiMessageCount: {
    $sum: {
      $cond: [{ $eq: ['$obj', ChatRoleEnum.AI] }, 1, 0]
    }
  }
};

/** 列表与导出共用的历史内联积分 `$group` 字段（与基线聚合表达式 1:1 对齐）。 */
const CHAT_ITEM_LEGACY_POINTS_GROUP_FIELD = {
  totalPointsFromChatItem: {
    $sum: {
      $reduce: {
        input: { $ifNull: ['$responseData', []] },
        initialValue: 0,
        in: { $add: ['$$value', { $ifNull: ['$$this.totalPoints', 0] }] }
      }
    }
  }
};

const EMPTY_FEEDBACK_STATS: ChatItemFeedbackStatsDTO = {
  goodFeedbackCount: 0,
  badFeedbackCount: 0,
  unreadGoodFeedbackCount: 0,
  unreadBadFeedbackCount: 0
};

/** ChatItem 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoChatItemRepository
  extends MongoRepositoryBase<ChatItemMongoDoc, typeof ChatItemReadSchema>
  implements ChatItemRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatItemMongoCollection,
      readSchema: ChatItemReadSchema,
      runtime
    });
  }

  private buildSourceFilter({
    sourceType,
    sourceId
  }: ChatItemSourceScope): FilterQuery<ChatItemMongoDoc> | null {
    const filter = buildChatSourceTypeFilter(sourceType);
    const appId = this.tryOid(sourceId);
    return appId === null ? null : { appId, ...filter };
  }

  private buildChatScopeFilter({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
    }): FilterQuery<ChatItemMongoDoc> | null {
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const filter: FilterQuery<ChatItemMongoDoc> = {
      ...sourceFilter,
      chatId
    };

    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return null;
      }
      filter.teamId = teamOid;
    }

    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (tmbOid === null) {
        return null;
      }
      filter.tmbId = tmbOid;
    }

    if (!includeDeleted) {
      filter.deleteTime = null;
    }

    return filter;
  }

  private buildIdRangeCondition(
    range?: ChatItemIdRange
  ): Record<string, Types.ObjectId> | undefined | null {
    if (range === undefined) {
      return undefined;
    }

    const condition: Record<string, Types.ObjectId> = {};
    if (range.gt !== undefined) {
      const oid = this.tryOid(range.gt);
      if (oid === null) return null;
      condition.$gt = oid;
    }
    if (range.gte !== undefined) {
      const oid = this.tryOid(range.gte);
      if (oid === null) return null;
      condition.$gte = oid;
    }
    if (range.lt !== undefined) {
      const oid = this.tryOid(range.lt);
      if (oid === null) return null;
      condition.$lt = oid;
    }
    if (range.lte !== undefined) {
      const oid = this.tryOid(range.lte);
      if (oid === null) return null;
      condition.$lte = oid;
    }

    return Object.keys(condition).length > 0 ? condition : undefined;
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateChatItemWriteInput[];
  } & DbWriteOptions): Promise<ChatItemRefDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const docsToInsert: Record<string, unknown>[] = [];
    const createdRefs: ChatItemRefDTO[] = [];

    for (const item of items) {
      const parsed = CreateChatItemWriteSchema.parse(item);
      const id = parsed._id ?? createEntityId();
      const dataId = parsed.dataId ?? getNanoid(24);
      const doc: Record<string, unknown> = {
        _id: this.oid(id),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        sourceType: parsed.sourceType,
        appId: this.oid(parsed.sourceId),
        chatId: parsed.chatId,
        dataId,
        time: parsed.time ?? now,
        hideInUI: parsed.hideInUI ?? false,
        obj: parsed.obj,
        value: parsed.value ?? [],
        citeCollectionIds: parsed.citeCollectionIds ?? [],
        customFeedbacks: parsed.customFeedbacks ?? [],
        deleteTime: parsed.deleteTime ?? null,
        // 与旧 Mongoose Model.create 默认 versionKey 保持 1:1，确保滚动升级期交互续跑乐观并发锁互操作。
        __v: 0,
        ...omitUndefinedFields({
          userId: parsed.userId !== undefined ? this.oid(parsed.userId) : undefined,
          memories: parsed.memories,
          errorMsg: parsed.errorMsg,
          durationSeconds: parsed.durationSeconds,
          userGoodFeedback: parsed.userGoodFeedback,
          userBadFeedback: parsed.userBadFeedback,
          adminFeedback: parsed.adminFeedback,
          isFeedbackRead: parsed.isFeedbackRead
        })
      };
      docsToInsert.push(doc);
      createdRefs.push(this.parseRow({ _id: id, dataId }, ChatItemRefReadSchema));
    }

    // 非活跃事务沿用原 writePrimary（w:1, journal:false）；活跃事务内严禁下发单语句 writeConcern。
    // 开启 ignoreUndefined 保持与旧 Mongoose Model.create 一致：忽略未定义键，同时保留显式 null。
    const insertOpts = this.isInActiveTransaction(txOpts)
      ? { ...txOpts, ordered: true, ignoreUndefined: true }
      : {
          ...txOpts,
          ordered: true,
          writeConcern: { w: 1 as const, journal: false },
          ignoreUndefined: true
        };

    for (const chunk of this.chunkBatch(docsToInsert, CHAT_ITEM_CHUNK_SIZE)) {
      await this.withUniqueConflict(() => this.model.collection.insertMany(chunk, insertOpts));
    }

    return createdRefs;
  }

  async softDeleteByDataIds({
    sourceType,
    sourceId,
    chatId,
    dataIds,
    deleteTime,
    tx
  }: ChatItemChatScope & {
    dataIds: readonly string[];
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return 0;
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return 0;
    }

    let modifiedCount = 0;
    for (const chunk of this.chunkBatch(uniqueDataIds, CHAT_ITEM_CHUNK_SIZE)) {
      const res = await this.model.updateMany(
        {
          ...sourceFilter,
          chatId,
          dataId: buildEqOrInFilter(chunk),
          deleteTime: null
        },
        {
          $set: { deleteTime: validDeleteTime }
        },
        txOpts
      );
      modifiedCount += res.modifiedCount ?? 0;
    }

    return modifiedCount;
  }

  async deleteBySource({
    sourceType,
    sourceId,
    limit,
    chatIds,
    tx
  }: ChatItemSourceScope & {
    limit?: number;
    chatIds?: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) {
      return 0;
    }

    if (limit !== undefined) {
      return this.deleteManyPage({
        filter: { ...sourceFilter, ...(chatIds ? { chatId: { $in: [...chatIds] } } : {}) },
        limit,
        txOpts
      });
    }
    if (chatIds === undefined) {
      return this.deleteManyCount(sourceFilter, txOpts);
    }

    return this.deleteManyByInChunks({
      // 与主表一致，空数组不删除，历史空串是必须精确匹配的会话键。
      values: Array.from(new Set(chatIds)),
      chunkSize: CHAT_ITEM_CHUNK_SIZE,
      buildFilter: (chatIdFilter) => ({
        ...sourceFilter,
        chatId: chatIdFilter
      }),
      txOpts
    });
  }

  async reassignChatId({
    sourceType,
    sourceId,
    fromChatId,
    toChatId,
    tx
  }: ChatItemSourceScope & {
    fromChatId: string;
    toChatId: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || fromChatId.length === 0 || toChatId.length === 0) {
      return 0;
    }

    const res = await this.model.updateMany(
      {
        ...sourceFilter,
        chatId: fromChatId
      },
      {
        $set: { chatId: toChatId }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async findExistingDataId({
    sourceType,
    sourceId,
    chatId,
    dataIds,
    obj,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataIds: readonly string[];
    obj?: ChatRoleEnum;
  } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validObj = obj !== undefined ? ChatItemRoleSchema.parse(obj) : undefined;
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return null;
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return null;
    }

    for (const chunk of this.chunkBatch(uniqueDataIds, CHAT_ITEM_CHUNK_SIZE)) {
      const doc = await this.model
        .findOne(
          {
            ...sourceFilter,
            chatId,
            ...(validObj !== undefined ? { obj: validObj } : {}),
            dataId: buildEqOrInFilter(chunk)
          },
          { _id: 1, dataId: 1 },
          readOpts
        )
        .lean();

      if (doc !== null) {
        const parsed = this.parseRow(doc, ChatItemDataIdReadSchema);
        if (parsed.dataId !== undefined && parsed.dataId.length > 0) {
          return parsed.dataId;
        }
      }
    }

    return null;
  }

  async findActiveRefByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    obj,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
    obj: ChatRoleEnum;
  } & DbReadOptions): Promise<ChatItemRefDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validObj = ChatItemRoleSchema.parse(obj);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted: false
    });
    if (scopeFilter === null || dataId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          dataId,
          obj: validObj
        },
        { _id: 1, dataId: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemRefReadSchema) : null;
  }

  async findTimeByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
  } & DbReadOptions): Promise<ChatItemTimeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId,
          dataId
        },
        { _id: 1, time: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemTimeReadSchema) : null;
  }

  async findAiInlineResponseByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    mode = 'full',
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
    mode?: ChatItemInlineResponseReadMode;
  } & DbReadOptions): Promise<ChatItemInlineResponseDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const resolvedMode = ChatItemInlineResponseReadModeSchema.parse(mode);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const projection =
      resolvedMode === 'quoteAuth'
        ? CHAT_ITEM_INLINE_QUOTE_AUTH_PROJECTION
        : { _id: 1, dataId: 1, obj: 1, responseData: 1 };

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId,
          dataId,
          obj: ChatRoleEnum.AI
        },
        projection,
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemInlineResponseReadSchema) : null;
  }

  async findAiUserFeedbackByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
  } & DbReadOptions): Promise<ChatItemUserFeedbackDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...sourceFilter,
          chatId,
          dataId,
          obj: ChatRoleEnum.AI
        },
        { _id: 1, obj: 1, userGoodFeedback: 1, userBadFeedback: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemUserFeedbackReadSchema) : null;
  }

  async findLogPushItemById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
  } & DbReadOptions): Promise<ChatItemLogPushDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const itemOid = this.tryOid(id);
    if (itemOid === null) {
      return null;
    }

    const doc = await this.model
      .findById(
        itemOid,
        {
          _id: 1,
          obj: 1,
          dataId: 1,
          value: 1,
          durationSeconds: 1,
          userGoodFeedback: 1,
          userBadFeedback: 1,
          time: 1
        },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemLogPushReadSchema) : null;
  }

  async findActiveAiForInteractiveUpdate({
    sourceType,
    sourceId,
    chatId,
    dataId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
  } & DbReadOptions): Promise<ChatItemInteractiveUpdateDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted: false
    });
    if (scopeFilter === null || dataId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          dataId,
          obj: ChatRoleEnum.AI
        },
        {
          _id: 1,
          obj: 1,
          __v: 1,
          value: 1,
          customFeedbacks: 1,
          citeCollectionIds: 1,
          memories: 1,
          durationSeconds: 1
        },
        readOpts
      )
      .lean();

    if (doc === null) {
      return null;
    }

    const { __v, ...rest } = doc;
    return this.parseRow(
      {
        ...rest,
        version: __v ?? null
      },
      ChatItemInteractiveUpdateReadSchema
    );
  }

  async findLatestActiveInteractiveTail({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatItemChatScope & DbReadOptions): Promise<ChatItemInteractiveTailDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted: false
    });
    if (scopeFilter === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        scopeFilter,
        {
          _id: 1,
          dataId: 1,
          obj: 1,
          'value.interactive': 1,
          'value.displayOnly': 1
        },
        {
          ...readOpts,
          sort: { _id: -1 }
        }
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemInteractiveTailReadSchema) : null;
  }

  async findActiveValueByScope({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    dataId,
    obj,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    teamId: string;
    tmbId: string;
    dataId: string;
    obj: ChatRoleEnum;
  } & DbReadOptions): Promise<ChatItemValueDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validObj = ChatItemRoleSchema.parse(obj);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted: false
    });
    if (scopeFilter === null || dataId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          dataId,
          obj: validObj
        },
        { _id: 1, value: 1 },
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemValueReadSchema) : null;
  }

  async countByChat({
    sourceType,
    sourceId,
    chatId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted
    });
    if (scopeFilter === null) {
      return 0;
    }

    return this.model.countDocuments(
      {
        ...scopeFilter,
        ...READABLE_CHAT_ITEM_EXPR
      },
      readOpts
    );
  }

  async findByDataId({
    sourceType,
    sourceId,
    chatId,
    dataId,
    obj,
    includeDeleted = false,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    dataId: string;
    obj?: ChatRoleEnum;
    includeDeleted?: boolean;
    fields?: readonly ChatItemSelectableField[];
  } & DbReadOptions): Promise<ChatItemProjectedDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validObj = obj !== undefined ? ChatItemRoleSchema.parse(obj) : undefined;
    const projection = buildSelectableProjection(fields);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted
    });
    if (scopeFilter === null || dataId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          dataId,
          ...(validObj !== undefined ? { obj: validObj } : {})
        },
        projection,
        readOpts
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemProjectedReadSchema) : null;
  }

  async findLatestContextCheckpoint({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      fields?: readonly ChatItemSelectableField[];
    } & DbReadOptions): Promise<ChatItemProjectedDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const projection = buildSelectableProjection(fields);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scopeFilter === null) {
      return null;
    }

    // Phase 1A Mongo 原生查询存量文档 `value` 载荷，零新持久化列要求；Phase 1B OceanBase 对应 `has_context_checkpoint` 索引列。
    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          obj: ChatRoleEnum.AI,
          value: {
            $elemMatch: {
              contextCheckpoint: { $type: 'string' },
              displayOnly: { $ne: true }
            }
          }
        },
        projection,
        {
          ...readOpts,
          sort: { _id: -1 }
        }
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemProjectedReadSchema) : null;
  }

  async findLatestPlan({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      fields: readonly ChatItemSelectableField[];
    } & DbReadOptions): Promise<ChatItemProjectedDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const projection = buildSelectableProjection(fields);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scopeFilter === null) {
      return null;
    }

    // Phase 1A Mongo 原生查询存量文档 `value` 载荷（含 `plan: null` 清除标记）；Phase 1B OceanBase 对应 `has_plan` 索引列。
    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          obj: ChatRoleEnum.AI,
          value: {
            $elemMatch: {
              plan: { $exists: true },
              displayOnly: { $ne: true }
            }
          }
        },
        projection,
        {
          ...readOpts,
          sort: { _id: -1 }
        }
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemProjectedReadSchema) : null;
  }

  async listByChat({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    fields,
    sortDirection,
    idRange,
    offset,
    limit,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      fields: readonly ChatItemSelectableField[];
      sortDirection: 'asc' | 'desc';
      idRange?: ChatItemIdRange;
      offset?: number;
      limit?: number;
    } & DbReadOptions): Promise<ChatItemProjectedDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const projection = buildSelectableProjection(fields);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scopeFilter === null) {
      return [];
    }

    const idCondition = this.buildIdRangeCondition(idRange);
    if (idCondition === null) {
      return [];
    }

    const queryFilter: FilterQuery<ChatItemMongoDoc> = {
      ...scopeFilter,
      ...(idCondition !== undefined ? { _id: idCondition } : {}),
      ...READABLE_CHAT_ITEM_EXPR
    };
    const sort: { _id: 1 | -1 } = { _id: sortDirection === 'asc' ? 1 : -1 };
    const safeOffset =
      offset !== undefined && Number.isFinite(offset) && offset > 0
        ? Math.trunc(offset)
        : undefined;
    const targetLimit =
      limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : undefined;

    const docs = await this.model
      .find(queryFilter, projection, {
        ...readOpts,
        sort,
        ...(safeOffset !== undefined ? { skip: safeOffset } : {}),
        ...(targetLimit !== undefined ? { limit: targetLimit } : {})
      })
      .lean();

    return this.parseList(docs, ChatItemProjectedReadSchema);
  }

  async findPairedIdByDataIdAndRole({
    sourceType,
    sourceId,
    chatId,
    includeDeleted = false,
    dataId,
    obj,
    direction,
    anchorId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    includeDeleted?: boolean;
    dataId: string;
    obj: ChatRoleEnum;
    direction: 'before' | 'after';
    anchorId: string;
  } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validObj = ChatItemRoleSchema.parse(obj);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted
    });
    const anchorOid = this.tryOid(anchorId);
    if (scopeFilter === null || dataId.length === 0 || anchorOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          ...scopeFilter,
          dataId,
          obj: validObj,
          _id: direction === 'before' ? { $lt: anchorOid } : { $gt: anchorOid }
        },
        { _id: 1 },
        {
          ...readOpts,
          sort: { _id: direction === 'before' ? -1 : 1 }
        }
      )
      .lean();

    return doc !== null ? this.parseRow(doc, ChatItemIdReadSchema)._id : null;
  }

  async existsInIdDirection({
    sourceType,
    sourceId,
    chatId,
    includeDeleted = false,
    obj,
    direction,
    anchorId,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    includeDeleted?: boolean;
    obj?: ChatRoleEnum;
    direction: 'before' | 'after';
    anchorId: string;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validObj = obj !== undefined ? ChatItemRoleSchema.parse(obj) : undefined;
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted
    });
    const anchorOid = this.tryOid(anchorId);
    if (scopeFilter === null || anchorOid === null) {
      return false;
    }

    const found = await this.model
      .exists({
        ...scopeFilter,
        ...(validObj !== undefined ? { obj: validObj } : {}),
        ...READABLE_CHAT_ITEM_EXPR,
        _id: direction === 'before' ? { $lt: anchorOid } : { $gt: anchorOid }
      })
      .setOptions(readOpts);

    return found !== null;
  }

  async listByDataIds({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    includeDeleted = false,
    dataIds,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope &
    ChatItemOwnerFilter & {
      includeDeleted?: boolean;
      dataIds: readonly string[];
      fields: readonly ChatItemSelectableField[];
    } & DbReadOptions): Promise<ChatItemProjectedDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const projection = buildSelectableProjection(fields);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted
    });
    if (scopeFilter === null) {
      return [];
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: uniqueDataIds,
      chunkSize: CHAT_ITEM_CHUNK_SIZE,
      buildFilter: (dataIdFilter) => ({
        ...scopeFilter,
        dataId: dataIdFilter
      }),
      projection,
      readSchema: ChatItemProjectedReadSchema,
      readOpts
    });

    rows.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    return rows;
  }

  async listWorkflowBuilderTaskReferenceItems({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    referenceDataIds,
    toolFunctionNames,
    taskId,
    fields,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    teamId: string;
    tmbId: string;
    referenceDataIds: readonly string[];
    toolFunctionNames: readonly string[];
    taskId: string;
    fields: readonly ChatItemSelectableField[];
  } & DbReadOptions): Promise<ChatItemProjectedDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const projection = buildSelectableProjection(fields);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted: false
    });
    if (scopeFilter === null) {
      return [];
    }

    const uniqueReferenceIds = dedupeNonEmptyStrings(referenceDataIds);
    const uniqueToolNames = dedupeNonEmptyStrings(toolFunctionNames);
    const orBranches: FilterQuery<ChatItemMongoDoc>[] = [];

    if (uniqueReferenceIds.length > 0) {
      orBranches.push({ dataId: buildEqOrInFilter(uniqueReferenceIds) });
    }
    if (uniqueToolNames.length > 0 && taskId.length > 0) {
      orBranches.push({
        obj: ChatRoleEnum.AI,
        value: {
          $elemMatch: {
            tools: {
              $elemMatch: {
                functionName: buildEqOrInFilter(uniqueToolNames),
                response: { $regex: `"taskId"\\s*:\\s*"${replaceRegChars(taskId)}"` }
              }
            }
          }
        }
      });
    }
    if (orBranches.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(mergeFilterWithOr(scopeFilter, orBranches), projection, {
        ...readOpts,
        sort: { _id: 1 }
      })
      .lean();

    return this.parseList(docs, ChatItemProjectedReadSchema);
  }

  async finalizePreparedItem({
    sourceType,
    sourceId,
    chatId,
    dataId,
    obj,
    data,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    obj: ChatRoleEnum;
    data: FinalizeChatItemWriteInput;
  } & DbWriteOptions): Promise<string | null> {
    const txOpts = this.txOpts(tx);
    const validObj = ChatItemRoleSchema.parse(obj);
    const parsedData = FinalizeChatItemWriteSchema.parse(data);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return null;
    }

    const filter: FilterQuery<ChatItemMongoDoc> = {
      ...sourceFilter,
      chatId,
      dataId,
      obj: validObj
    };
    const setPayload = omitUndefinedFields(parsedData);

    if (Object.keys(setPayload).length === 0) {
      const existing = await this.model.findOne(filter, { _id: 1 }, txOpts).lean();
      return existing !== null ? this.parseRow(existing, ChatItemIdReadSchema)._id : null;
    }

    const updated = await this.model
      .findOneAndUpdate(
        filter,
        { $set: setPayload },
        {
          ...txOpts,
          projection: { _id: 1 },
          returnDocument: 'after',
          ignoreUndefined: true
        }
      )
      .lean();

    return updated !== null ? this.parseRow(updated, ChatItemIdReadSchema)._id : null;
  }

  async setAiErrorMsg({
    sourceType,
    sourceId,
    chatId,
    dataId,
    errorMsg,
    partialValue,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    errorMsg: string;
    partialValue?: FinalizeChatItemWriteInput['value'];
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validErrorMsg = z.string().parse(errorMsg);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }

    const baseFilter: FilterQuery<ChatItemMongoDoc> = {
      ...sourceFilter,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    };

    if (partialValue && partialValue.length > 0) {
      // 仅当当前 AI 占位尚未写入有效内容（value 缺失、显式标量 null 或空数组）时补填已过审半截，
      // 显式排除含 null 元素的非空数组（value.0 存在）及历史非数组内容。
      const filledRes = await this.model.updateOne(
        mergeFilterWithOr(baseFilter, [
          { value: { $exists: false } },
          { value: { $type: 'null' }, 'value.0': { $exists: false } },
          { value: { $size: 0 } }
        ]),
        {
          $set: {
            errorMsg: validErrorMsg,
            value: partialValue
          }
        },
        txOpts
      );
      if ((filledRes.matchedCount ?? 0) > 0) {
        return true;
      }
    }

    const res = await this.model.updateOne(
      baseFilter,
      {
        $set: { errorMsg: validErrorMsg }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateInteractiveAiItem({
    id,
    expectedVersion,
    data,
    tx
  }: {
    id: string;
    expectedVersion: number | null;
    data: UpdateInteractiveChatItemWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validExpectedVersion = NonNegativeIntSchema.nullable().parse(expectedVersion);
    const parsedData = UpdateInteractiveChatItemWriteSchema.parse(data);
    const itemOid = this.tryOid(id);
    if (itemOid === null) {
      return false;
    }

    const setPayload = omitUndefinedFields(parsedData);
    // 保留与旧 Mongoose .save({ session }) 等价的乐观并发锁：
    // 有数字版本号时校验 __v 并原子 +1；缺失/__v 为 null 的历史记录仅匹配 __v: null 并初始化为 1。
    const filter: FilterQuery<ChatItemMongoDoc> =
      validExpectedVersion !== null
        ? { _id: itemOid, __v: validExpectedVersion }
        : { _id: itemOid, __v: null };
    const update: Record<string, unknown> =
      validExpectedVersion !== null
        ? { $set: setPayload, $inc: { __v: 1 } }
        : { $set: { ...setPayload, __v: 1 } };

    const res = await this.model.updateOne(filter, update, {
      ...txOpts,
      ignoreUndefined: true
    });
    return (res.matchedCount ?? 0) === 1;
  }

  async patchValueInteractiveEntries({
    id,
    updates,
    tx
  }: {
    id: string;
    updates: readonly ChatItemInteractiveEntryPatch[];
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedUpdates = updates.map((entry) => ChatItemInteractiveEntryPatchSchema.parse(entry));
    const itemOid = this.tryOid(id);
    if (itemOid === null || parsedUpdates.length === 0) {
      return false;
    }

    const setFields: Record<string, unknown> = {};
    const unsetFields: Record<string, ''> = {};
    for (const entry of parsedUpdates) {
      if (entry.interactive !== null) {
        setFields[`value.${entry.index}.interactive`] = entry.interactive;
      } else {
        unsetFields[`value.${entry.index}.interactive`] = '';
      }
    }

    const update: Record<string, unknown> = {};
    if (Object.keys(setFields).length > 0) {
      update.$set = setFields;
    }
    if (Object.keys(unsetFields).length > 0) {
      update.$unset = unsetFields;
    }

    const res = await this.model.updateOne({ _id: itemOid }, update, {
      ...txOpts,
      ignoreUndefined: true
    });
    return (res.matchedCount ?? 0) > 0;
  }

  async updateInteractiveCardStatus({
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    interruptIds,
    fromStatus,
    toStatus,
    tx
  }: ChatItemChatScope & {
    aiChatItemDataId: string;
    interruptIds: readonly string[];
    fromStatus: InteractiveCardStatus;
    toStatus: InteractiveCardStatus;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateInteractiveCardStatusWriteSchema.parse({
      interruptIds,
      fromStatus,
      toStatus
    });
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      includeDeleted: false
    });
    const uniqueInterruptIds = dedupeNonEmptyStrings(parsed.interruptIds);
    if (scopeFilter === null || aiChatItemDataId.length === 0 || uniqueInterruptIds.length === 0) {
      return false;
    }

    // 使用聚合更新管道同步修改目标卡片状态并原子递增 __v（缺失与显式 null 按 0 递增至 1，规避 Mongo 8 对 null 执行 $inc 报 TypeMismatch）。
    const updatePipeline: Record<string, unknown>[] = [
      {
        $set: {
          value: {
            $cond: [
              { $isArray: '$value' },
              {
                $map: {
                  input: '$value',
                  as: 'item',
                  in: {
                    $cond: [
                      {
                        $and: [
                          { $eq: [{ $type: '$$item.interactive' }, 'object'] },
                          {
                            $in: [
                              '$$item.interactive.interruptId',
                              { $literal: uniqueInterruptIds }
                            ]
                          },
                          {
                            $eq: ['$$item.interactive.status', { $literal: parsed.fromStatus }]
                          }
                        ]
                      },
                      {
                        $mergeObjects: [
                          '$$item',
                          {
                            interactive: {
                              $mergeObjects: [
                                '$$item.interactive',
                                { status: { $literal: parsed.toStatus } }
                              ]
                            }
                          }
                        ]
                      },
                      '$$item'
                    ]
                  }
                }
              },
              '$value'
            ]
          },
          ...(parsed.toStatus !== parsed.fromStatus
            ? {
                __v: {
                  $add: [{ $cond: [{ $isNumber: '$__v' }, '$__v', 0] }, 1]
                }
              }
            : {})
        }
      }
    ];

    const res = await this.model.updateOne(
      {
        ...scopeFilter,
        dataId: aiChatItemDataId,
        obj: ChatRoleEnum.AI,
        value: {
          $elemMatch: {
            'interactive.interruptId': { $in: uniqueInterruptIds },
            'interactive.status': parsed.fromStatus
          }
        }
      },
      updatePipeline,
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateAdminFeedback({
    sourceType,
    sourceId,
    chatId,
    dataId,
    adminFeedback,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    adminFeedback: AdminFbkType;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedFeedback = AdminFbkSchema.parse(adminFeedback);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI
      },
      {
        $set: {
          adminFeedback: omitUndefinedFields(parsedFeedback)
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateUserFeedback({
    sourceType,
    sourceId,
    chatId,
    dataId,
    userGoodFeedback,
    userBadFeedback,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    userGoodFeedback?: string | null;
    userBadFeedback?: string | null;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateUserFeedbackWriteSchema.parse({
      userGoodFeedback,
      userBadFeedback
    });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }

    const setFields: Record<string, string | null> = {};
    const unsetFields: Record<string, ''> = {};

    if (parsed.userBadFeedback === undefined) {
      unsetFields.userBadFeedback = '';
    } else {
      setFields.userBadFeedback = parsed.userBadFeedback;
    }

    if (parsed.userGoodFeedback === undefined) {
      unsetFields.userGoodFeedback = '';
    } else {
      setFields.userGoodFeedback = parsed.userGoodFeedback;
    }

    const updateQuery: { $set?: Record<string, string | null>; $unset?: Record<string, ''> } = {};
    if (Object.keys(setFields).length > 0) {
      updateQuery.$set = setFields;
    }
    if (Object.keys(unsetFields).length > 0) {
      updateQuery.$unset = unsetFields;
    }

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI
      },
      updateQuery,
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateFeedbackReadStatus({
    sourceType,
    sourceId,
    chatId,
    dataId,
    isRead,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    isRead: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validIsRead = z.boolean().parse(isRead);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI
      },
      {
        $set: { isFeedbackRead: validIsRead }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async removeCustomFeedbackAtIndex({
    sourceType,
    sourceId,
    chatId,
    dataId,
    index,
    tx
  }: ChatItemChatScope & {
    dataId: string;
    index: number;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validIndex = NonNegativeIntSchema.parse(index);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0 || dataId.length === 0) {
      return false;
    }

    // 单语句原子管道等价替换旧版 `$unset customFeedbacks.<index>` + `$pull null`：
    // 1. 仅匹配数组型 `customFeedbacks`（防历史 null/非数组值触发服务端异常）；
    // 2. 同一步移除目标下标并清理数组中历史 null 项，消除并发可见空洞。
    const res = await this.model.updateOne(
      {
        ...sourceFilter,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI,
        customFeedbacks: { $type: 'array' }
      },
      [
        {
          $set: {
            customFeedbacks: {
              $reduce: {
                input: { $range: [0, { $size: '$customFeedbacks' }] },
                initialValue: [],
                in: {
                  $let: {
                    vars: { elem: { $arrayElemAt: ['$customFeedbacks', '$$this'] } },
                    in: {
                      $cond: [
                        { $or: [{ $eq: ['$$this', validIndex] }, { $eq: ['$$elem', null] }] },
                        '$$value',
                        { $concatArrays: ['$$value', ['$$elem']] }
                      ]
                    }
                  }
                }
              }
            }
          }
        }
      ],
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async listActiveWorkflowBuilderVersionItems({
    sourceType,
    sourceId,
    chatId,
    teamId,
    tmbId,
    limit,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    teamId?: string;
    tmbId: string;
    limit?: number;
  } & DbReadOptions): Promise<ChatItemWorkflowBuilderVersionItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tmbId,
      includeDeleted: false
    });
    if (scopeFilter === null) {
      return [];
    }

    const queryOptions: MongoReadOpts & { sort: { _id: -1 }; limit?: number } = {
      ...readOpts,
      sort: { _id: -1 }
    };
    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      queryOptions.limit = Math.trunc(limit);
    }

    const docs = await this.model
      .find(
        {
          ...scopeFilter,
          obj: ChatRoleEnum.AI,
          'value.workflowBuilderVersion': { $exists: true }
        },
        { _id: 1, dataId: 1, value: 1 },
        queryOptions
      )
      .lean();

    return this.parseList(docs, ChatItemWorkflowBuilderVersionItemReadSchema);
  }

  async prependWorkflowBuilderVersionIfAbsent({
    sourceType,
    sourceId,
    chatId,
    tmbId,
    dataId,
    version,
    tx
  }: ChatItemChatScope & {
    tmbId: string;
    dataId: string;
    version: WorkflowBuilderVersion;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedVersion = WorkflowBuilderVersionSchema.parse(version);
    const scopeFilter = this.buildChatScopeFilter({
      sourceType,
      sourceId,
      chatId,
      tmbId,
      includeDeleted: false
    });
    if (scopeFilter === null || dataId.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        ...scopeFilter,
        dataId,
        obj: ChatRoleEnum.AI,
        'value.workflowBuilderVersion': { $exists: false }
      },
      {
        $push: {
          value: {
            $each: [{ workflowBuilderVersion: parsedVersion }],
            $position: 0
          }
        }
      },
      { ...txOpts, ignoreUndefined: true }
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async commitWorkflowBuilderVersionApplied({
    id,
    checksum,
    appliedVersion,
    tx
  }: {
    id: string;
    checksum: string;
    appliedVersion: WorkflowBuilderVersion;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedVersion = WorkflowBuilderVersionSchema.parse(appliedVersion);
    const itemOid = this.tryOid(id);
    if (itemOid === null || checksum.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: itemOid,
        'value.workflowBuilderVersion.checksum': checksum,
        'value.workflowBuilderVersion.appliedAt': { $exists: false }
      },
      {
        $set: {
          'value.$[entry].workflowBuilderVersion': parsedVersion
        }
      },
      {
        ...txOpts,
        arrayFilters: [{ 'entry.workflowBuilderVersion.checksum': checksum }],
        ignoreUndefined: true
      }
    );
    return (res.modifiedCount ?? 0) > 0;
  }

  async listFeedbackDataIds({
    sourceType,
    sourceId,
    chatId,
    feedbackType,
    unreadOnly = false,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    feedbackType: ChatItemFeedbackFilterType;
    unreadOnly?: boolean;
  } & DbReadOptions): Promise<{ total: number; dataIds: string[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validFeedbackType = ChatItemFeedbackFilterTypeSchema.parse(feedbackType);
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return { total: 0, dataIds: [] };
    }

    const goodCondition: FilterQuery<ChatItemMongoDoc> = unreadOnly
      ? { userGoodFeedback: { $exists: true, $ne: null }, isFeedbackRead: { $ne: true } }
      : { userGoodFeedback: { $exists: true, $ne: null } };
    const badCondition: FilterQuery<ChatItemMongoDoc> = unreadOnly
      ? { userBadFeedback: { $exists: true, $ne: null }, isFeedbackRead: { $ne: true } }
      : { userBadFeedback: { $exists: true, $ne: null } };

    const feedbackFilter: FilterQuery<ChatItemMongoDoc> = (() => {
      switch (validFeedbackType) {
        case 'good':
          return { ...sourceFilter, chatId, obj: ChatRoleEnum.AI, ...goodCondition };
        case 'bad':
          return { ...sourceFilter, chatId, obj: ChatRoleEnum.AI, ...badCondition };
        case 'has_feedback':
          return mergeFilterWithOr(
            {
              ...sourceFilter,
              chatId,
              obj: ChatRoleEnum.AI
            },
            [goodCondition, badCondition]
          );
      }
    })();

    const [docs, total] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.model
          .find(feedbackFilter, { _id: 1, dataId: 1 }, { ...readOpts, sort: { _id: 1 } })
          .lean(),
      runSecond: () => this.model.countDocuments(feedbackFilter, readOpts)
    });

    const dataIds = this.parseList(docs, ChatItemDataIdReadSchema)
      .map((item) => item.dataId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    return { total, dataIds };
  }

  async aggregateFeedbackStats({
    sourceType,
    sourceId,
    chatId,
    tx,
    useReadReplica
  }: ChatItemChatScope & DbReadOptions): Promise<ChatItemFeedbackStatsDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return { ...EMPTY_FEEDBACK_STATS };
    }

    const stats = await this.model
      .aggregate<Record<string, unknown>>(
        [
          {
            $match: {
              ...sourceFilter,
              chatId,
              obj: ChatRoleEnum.AI
            }
          },
          {
            $group: {
              _id: null,
              goodFeedbackCount: {
                $sum: {
                  $cond: [{ $ifNull: ['$userGoodFeedback', false] }, 1, 0]
                }
              },
              badFeedbackCount: {
                $sum: {
                  $cond: [{ $ifNull: ['$userBadFeedback', false] }, 1, 0]
                }
              },
              unreadGoodFeedbackCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $ne: [{ $ifNull: ['$isFeedbackRead', false] }, true] },
                        { $ne: [{ $ifNull: ['$userGoodFeedback', null] }, null] }
                      ]
                    },
                    1,
                    0
                  ]
                }
              },
              unreadBadFeedbackCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $ne: [{ $ifNull: ['$isFeedbackRead', false] }, true] },
                        { $ne: [{ $ifNull: ['$userBadFeedback', null] }, null] }
                      ]
                    },
                    1,
                    0
                  ]
                }
              }
            }
          }
        ],
        readOpts
      )
      .exec();

    const first = stats[0];
    if (first === undefined) {
      return { ...EMPTY_FEEDBACK_STATS };
    }

    const normalized = normalizeMongoNumericFields(first, [
      'goodFeedbackCount',
      'badFeedbackCount',
      'unreadGoodFeedbackCount',
      'unreadBadFeedbackCount'
    ]);
    return this.parseRow(normalized, ChatItemFeedbackStatsReadSchema);
  }

  async areCollectionsCitedInLatestAiItems({
    sourceType,
    sourceId,
    chatId,
    collectionIds,
    limit = DEFAULT_CITED_COLLECTION_WINDOW_LIMIT,
    tx,
    useReadReplica
  }: ChatItemChatScope & {
    collectionIds: readonly string[];
    limit?: number;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(
        `areCollectionsCitedInLatestAiItems limit must be a positive integer, got ${limit}`
      );
    }

    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null || chatId.length === 0) {
      return false;
    }

    const targetCollectionIds = collectionIds.map(String);
    const [authResult] = await this.model
      .aggregate<{ isAuthorized?: unknown }>(
        [
          {
            $match: {
              ...sourceFilter,
              chatId,
              obj: ChatRoleEnum.AI
            }
          },
          { $sort: { _id: -1 } },
          { $limit: limit },
          { $unwind: '$citeCollectionIds' },
          {
            $group: {
              _id: null,
              citeCollectionIds: { $addToSet: { $toString: '$citeCollectionIds' } }
            }
          },
          {
            $project: {
              _id: 0,
              isAuthorized: { $setIsSubset: [targetCollectionIds, '$citeCollectionIds'] }
            }
          }
        ],
        readOpts
      )
      .exec();

    return authResult?.isAuthorized === true;
  }

  async aggregateAppLogPageStats({
    sourceType,
    sourceId,
    chatIds,
    tx,
    useReadReplica
  }: ChatItemSourceScope & {
    chatIds: readonly string[];
  } & DbReadOptions): Promise<Map<string, ChatItemAppLogPageStatsDTO>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) {
      return new Map();
    }

    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (uniqueChatIds.length === 0) {
      return new Map();
    }

    const statsMap = new Map<string, ChatItemAppLogPageStatsDTO>();
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_CHUNK_SIZE)) {
      const stats = await this.model
        .aggregate<Record<string, unknown>>(
          [
            {
              $match: {
                ...sourceFilter,
                chatId: buildEqOrInFilter(chunk)
              }
            },
            {
              $group: {
                _id: '$chatId',
                messageCount: { $sum: 1 },
                ...CHAT_ITEM_RESPONSE_TIME_GROUP_FIELDS,
                adminMark: {
                  $sum: {
                    $cond: [{ $ifNull: ['$adminFeedback', false] }, 1, 0]
                  }
                },
                goodFeedback: {
                  $sum: {
                    $cond: [{ $ifNull: ['$userGoodFeedback', false] }, 1, 0]
                  }
                },
                badFeedback: {
                  $sum: {
                    $cond: [{ $ifNull: ['$userBadFeedback', false] }, 1, 0]
                  }
                },
                customFeedback: {
                  $sum: { $size: { $ifNull: ['$customFeedbacks', []] } }
                },
                ...CHAT_ITEM_LEGACY_POINTS_GROUP_FIELD
              }
            }
          ],
          withLocalReplicaReadOpts(readOpts, useReadReplica)
        )
        .exec();

      const normalizedRows = stats.map((row) =>
        normalizeMongoNumericFields(row, [
          'messageCount',
          'totalResponseTime',
          'aiMessageCount',
          'adminMark',
          'goodFeedback',
          'badFeedback',
          'customFeedback',
          'totalPointsFromChatItem'
        ])
      );
      for (const parsed of this.parseList(normalizedRows, ChatItemAppLogPageStatsRowSchema)) {
        statsMap.set(parsed._id, parsed);
      }
    }

    return statsMap;
  }

  async aggregateAppLogExportStats({
    sourceType,
    sourceId,
    chatIds,
    needResponseTime,
    needPoints,
    needFeedback,
    needCustomFeedback,
    needAnnotated,
    tx,
    useReadReplica
  }: ChatItemSourceScope & {
    chatIds: readonly string[];
    needResponseTime: boolean;
    needPoints: boolean;
    needFeedback: boolean;
    needCustomFeedback: boolean;
    needAnnotated: boolean;
  } & DbReadOptions): Promise<Map<string, ChatItemAppLogExportStatsDTO>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const aggregateOpts: MongoReadOpts & { allowDiskUse: true } = {
      ...withLocalReplicaReadOpts(readOpts, useReadReplica),
      allowDiskUse: true
    };
    const sourceFilter = this.buildSourceFilter({ sourceType, sourceId });
    if (sourceFilter === null) {
      return new Map();
    }

    const uniqueChatIds = dedupeNonEmptyStrings(chatIds);
    if (uniqueChatIds.length === 0) {
      return new Map();
    }

    const needFeedbackMeta = needFeedback || needCustomFeedback || needAnnotated;
    const groupStage: Record<string, unknown> = {
      _id: '$chatId',
      messageCount: { $sum: 1 },
      chatDetails: {
        $push: {
          id: '$_id',
          value: '$value'
        }
      },
      ...(needResponseTime ? CHAT_ITEM_RESPONSE_TIME_GROUP_FIELDS : {}),
      ...(needPoints ? CHAT_ITEM_LEGACY_POINTS_GROUP_FIELD : {}),
      ...(needFeedbackMeta
        ? {
            feedbackMeta: {
              $push: {
                _id: '$_id',
                ...(needFeedback
                  ? {
                      userGoodFeedback: '$userGoodFeedback',
                      userBadFeedback: '$userBadFeedback'
                    }
                  : {}),
                ...(needCustomFeedback ? { customFeedbacks: '$customFeedbacks' } : {}),
                ...(needAnnotated ? { adminFeedback: '$adminFeedback' } : {})
              }
            }
          }
        : {})
    };

    const projectStage: Record<string, unknown> = {
      _id: 1,
      messageCount: 1,
      chatDetails: { $slice: ['$chatDetails', -100] },
      ...(needResponseTime ? { totalResponseTime: 1, aiMessageCount: 1 } : {}),
      ...(needPoints ? { totalPointsFromChatItem: 1 } : {}),
      ...(needFeedback
        ? {
            userGoodFeedbackItems: {
              $filter: {
                input: '$feedbackMeta',
                as: 'item',
                cond: { $ifNull: ['$$item.userGoodFeedback', false] }
              }
            },
            userBadFeedbackItems: {
              $filter: {
                input: '$feedbackMeta',
                as: 'item',
                cond: { $ifNull: ['$$item.userBadFeedback', false] }
              }
            }
          }
        : {}),
      ...(needCustomFeedback
        ? {
            customFeedbackItems: {
              $filter: {
                input: '$feedbackMeta',
                as: 'item',
                cond: {
                  $gt: [{ $size: { $ifNull: ['$$item.customFeedbacks', []] } }, 0]
                }
              }
            }
          }
        : {}),
      ...(needAnnotated
        ? {
            markItems: {
              $filter: {
                input: '$feedbackMeta',
                as: 'item',
                cond: { $ifNull: ['$$item.adminFeedback', false] }
              }
            }
          }
        : {})
    };

    const statsMap = new Map<string, ChatItemAppLogExportStatsDTO>();
    for (const chunk of this.chunkBatch(uniqueChatIds, CHAT_ITEM_CHUNK_SIZE)) {
      const pipeline: PipelineStage[] = [
        {
          $match: {
            ...sourceFilter,
            chatId: buildEqOrInFilter(chunk)
          }
        },
        { $sort: { _id: 1 } },
        { $group: groupStage as PipelineStage.Group['$group'] },
        { $project: projectStage as PipelineStage.Project['$project'] }
      ];

      const stats = await this.model
        .aggregate<Record<string, unknown>>(pipeline, aggregateOpts)
        .exec();

      const normalizedRows = stats.map((row) =>
        normalizeMongoNumericFields(row, [
          'messageCount',
          'totalResponseTime',
          'aiMessageCount',
          'totalPointsFromChatItem'
        ])
      );
      for (const parsed of this.parseList(normalizedRows, ChatItemAppLogExportStatsRowSchema)) {
        statsMap.set(parsed._id, parsed);
      }
    }

    return statsMap;
  }
}
