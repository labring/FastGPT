import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatIdSchema, ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import type { AdminFbkType } from '@fastgpt/global/core/chat/type';
import type { WorkflowBuilderVersion } from '@fastgpt/global/core/workflow/builder/type';
import {
  InteractiveCardStatusWriteSchema,
  PersistedInteractiveCardWriteSchema,
  type InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 批量写入与 `$in` 查询/删除分片上限。 */
export const CHAT_ITEM_CHUNK_SIZE = 500;

/** 聊天消息角色严格枚举（决定轮次配对、交互续跑与权限归属，不可静默降级）。 */
export const ChatItemRoleSchema = strictEnum(ChatRoleEnum, {
  reason: '聊天消息角色决定会话轮次配对、交互续跑与反馈归属，不可静默降级'
});

/** 反馈记录筛选类型严格枚举。 */
export const ChatItemFeedbackFilterTypeSchema = strictEnum(
  ['has_feedback', 'good', 'bad'] as const,
  {
    reason: '反馈列表筛选枚举决定数据库过滤条件，非法值不可静默降级'
  }
);
export type ChatItemFeedbackFilterType = z.infer<typeof ChatItemFeedbackFilterTypeSchema>;

/** 历史分页与恢复查询支持投影的 DB 无关字段集合（替代空格拼接投影字符串）。 */
export const CHAT_ITEM_SELECTABLE_FIELDS = [
  'dataId',
  'obj',
  'value',
  'memories',
  'adminFeedback',
  'userGoodFeedback',
  'userBadFeedback',
  'time',
  'hideInUI',
  'durationSeconds',
  'errorMsg',
  'customFeedbacks',
  'isFeedbackRead',
  'deleteTime',
  'citeCollectionIds',
  'responseData'
] as const;

export const ChatItemSelectableFieldSchema = strictEnum(CHAT_ITEM_SELECTABLE_FIELDS, {
  reason: '受控的聊天消息可投影字段白名单，防止透传任意数据库路径或大字段'
});
export type ChatItemSelectableField = z.infer<typeof ChatItemSelectableFieldSchema>;

const PlainRecordSchema = z.custom<Record<string, unknown>>(isPlainRecord, {
  message: 'Expected a plain object'
});

const LooseStringArrayReadSchema = z
  .array(z.unknown())
  .transform((items) => items.filter((item): item is string => typeof item === 'string'));

const StringifiedIdArrayReadSchema = z
  .array(z.unknown())
  .transform((items) => items.map((item) => String(item)));

const TolerantEntityIdStringSchema = z.unknown().transform((value) => String(value));

/**
 * 聊天消息完整读模型基准 Schema（读宽写严）：
 * - 历史 App 记录可能缺失 `sourceType`，读出口安全归约为 `ChatSourceTypeEnum.app`；
 *   查询谓词仍保持与基线一致（仅匹配 `'app'` 与缺失 `sourceType`，不匹配显式 `null`）；
 * - 保留 `deleteTime`、`userGoodFeedback`、`userBadFeedback`、`responseData` 的 `null` vs `undefined` 三态，
 *   配合 `omitUndefinedFields` 还原 MongoDB `.lean()` 稀疏键语义；
 * - `value` 保持原始 JSON 数组由业务读边界按需归一化与降级，不因单条旧子项脏值阻断整页历史读取；
 * - 领域契约统一使用语义化 `sourceId`（MongoDB 物理集合原位保留历史列名 `appId`）。
 */
const ChatItemBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  userId: optionalNullToUndefined(EntityIdSchema),
  sourceType: nullishToDefault(ChatSourceTypeSchema, ChatSourceTypeEnum.app),
  sourceId: EntityIdSchema,
  chatId: z.string(),
  dataId: z.string(),
  time: optionalNullToUndefined(PersistedDateSchema),
  hideInUI: optionalNullToUndefined(z.boolean()),
  obj: ChatItemRoleSchema,
  value: nullishToDefault(z.array(z.unknown()), () => []),
  memories: optionalNullToUndefined(PlainRecordSchema),
  errorMsg: optionalNullToUndefined(z.string()),
  durationSeconds: optionalNullToUndefined(z.number()),
  citeCollectionIds: optionalNullToUndefined(StringifiedIdArrayReadSchema),
  userGoodFeedback: z.string().nullish(),
  userBadFeedback: z.string().nullish(),
  customFeedbacks: optionalNullToUndefined(LooseStringArrayReadSchema),
  adminFeedback: z.unknown().optional(),
  isFeedbackRead: optionalNullToUndefined(z.boolean()),
  deleteTime: PersistedDateSchema.nullish(),
  responseData: z.array(z.unknown()).nullish()
});

export const ChatItemReadSchema = ChatItemBaseReadSchema.transform((row) => ({
  _id: row._id,
  teamId: row.teamId,
  tmbId: row.tmbId,
  sourceType: row.sourceType,
  sourceId: row.sourceId,
  chatId: row.chatId,
  dataId: row.dataId,
  obj: row.obj,
  value: row.value,
  ...omitUndefinedFields({
    userId: row.userId,
    time: row.time,
    hideInUI: row.hideInUI,
    memories: row.memories,
    errorMsg: row.errorMsg,
    durationSeconds: row.durationSeconds,
    citeCollectionIds: row.citeCollectionIds,
    userGoodFeedback: row.userGoodFeedback,
    userBadFeedback: row.userBadFeedback,
    customFeedbacks: row.customFeedbacks,
    adminFeedback: row.adminFeedback,
    isFeedbackRead: row.isFeedbackRead,
    deleteTime: row.deleteTime,
    responseData: row.responseData
  })
}));
export type ChatItemDTO = z.infer<typeof ChatItemReadSchema>;

/** 仅含主键的极窄 Read Schema（用于写后回执、锚点定位与存在性检查，隔离无关历史脏字段）。 */
export const ChatItemIdReadSchema = ChatItemBaseReadSchema.pick({
  _id: true
});
export type ChatItemIdDTO = z.infer<typeof ChatItemIdReadSchema>;

/** 主键与业务 dataId 窄 Read Schema（用于批量创建返回与活跃 AI 身份确认）。 */
export const ChatItemRefReadSchema = ChatItemBaseReadSchema.pick({
  _id: true,
  dataId: true
});
export type ChatItemRefDTO = z.infer<typeof ChatItemRefReadSchema>;

/** 仅用于 dataId 查重的极窄 Read Schema。 */
export const ChatItemDataIdReadSchema = z.object({
  dataId: optionalNullToUndefined(z.string())
});

/** 引用详情时间过滤窄 Read Schema（仅投影 `_id`/`time`）。 */
export const ChatItemTimeReadSchema = z.object({
  _id: EntityIdSchema,
  time: optionalNullToUndefined(PersistedDateSchema)
});
export type ChatItemTimeDTO = z.infer<typeof ChatItemTimeReadSchema>;

/** 历史内联 `responseData` 读取模式（`quoteAuth` 仅投影引文鉴权所需最小子字段）。 */
export const ChatItemInlineResponseReadModeSchema = strictEnum(['full', 'quoteAuth'] as const, {
  reason: '历史内联节点响应读取模式决定投影范围，不可静默降级'
});
export type ChatItemInlineResponseReadMode = z.infer<typeof ChatItemInlineResponseReadModeSchema>;

/** 节点详情历史内联回退窄 Read Schema（精确保留 `responseData` 键存在性与 `null`/数组形态，坏非数组值降级为缺失）。 */
export const ChatItemInlineResponseReadSchema = z
  .object({
    _id: EntityIdSchema,
    dataId: optionalNullToUndefined(z.string()),
    obj: ChatItemRoleSchema,
    responseData: z.array(z.unknown()).nullish().catch(undefined)
  })
  .transform(({ _id, dataId, obj, responseData }) => ({
    _id,
    obj,
    ...omitUndefinedFields({ dataId, responseData })
  }));
export type ChatItemInlineResponseDTO = z.infer<typeof ChatItemInlineResponseReadSchema>;

/** 用户反馈更新前差值统计窄 Read Schema（仅投影 `_id`/`obj`/`userGoodFeedback`/`userBadFeedback`）。 */
export const ChatItemUserFeedbackReadSchema = z
  .object({
    _id: EntityIdSchema,
    obj: ChatItemRoleSchema,
    userGoodFeedback: z.string().nullish(),
    userBadFeedback: z.string().nullish()
  })
  .transform(({ _id, obj, userGoodFeedback, userBadFeedback }) => ({
    _id,
    obj,
    ...omitUndefinedFields({ userGoodFeedback, userBadFeedback })
  }));
export type ChatItemUserFeedbackDTO = z.infer<typeof ChatItemUserFeedbackReadSchema>;

/** 外部聊天日志推送窄 Read Schema（仅读取推送载荷实际消费的字段）。 */
export const ChatItemLogPushReadSchema = z
  .object({
    _id: EntityIdSchema,
    obj: ChatItemRoleSchema,
    dataId: optionalNullToUndefined(z.string()),
    value: nullishToDefault(z.array(z.unknown()), () => []),
    durationSeconds: z.number().optional().catch(undefined),
    userGoodFeedback: z.string().nullish().catch(undefined),
    userBadFeedback: z.string().nullish().catch(undefined),
    time: PersistedDateSchema.optional().catch(undefined)
  })
  .transform(({ _id, obj, value, ...rest }) => ({
    _id,
    obj,
    value,
    ...omitUndefinedFields(rest)
  }));
export type ChatItemLogPushDTO = z.infer<typeof ChatItemLogPushReadSchema>;

/** 交互续跑原位合并所需的 AI 消息窄 Read Schema（隔离无关历史反馈与内联响应字段，保留乐观并发版本号）。 */
export const ChatItemInteractiveUpdateReadSchema = z
  .object({
    _id: EntityIdSchema,
    obj: ChatItemRoleSchema,
    version: z.number().int().nonnegative().nullable(),
    value: nullishToDefault(z.array(z.unknown()), () => []),
    customFeedbacks: LooseStringArrayReadSchema.optional().catch(undefined),
    citeCollectionIds: StringifiedIdArrayReadSchema.optional().catch(undefined),
    memories: PlainRecordSchema.optional().catch(undefined),
    durationSeconds: z.number().optional().catch(undefined)
  })
  .transform(({ _id, obj, version, value, ...rest }) => ({
    _id,
    obj,
    version,
    value,
    ...omitUndefinedFields(rest)
  }));
export type ChatItemInteractiveUpdateDTO = z.infer<typeof ChatItemInteractiveUpdateReadSchema>;

const ChatItemInteractiveTailEntryReadSchema = z
  .object({
    interactive: z.unknown().optional(),
    displayOnly: z.boolean().optional().catch(undefined)
  })
  .transform(omitUndefinedFields);

/** 尾部旧版无 status 交互卡定格窄 Read Schema（仅投影 `_id`/`dataId`/`obj`/`value.interactive`/`value.displayOnly`）。 */
export const ChatItemInteractiveTailReadSchema = z
  .object({
    _id: EntityIdSchema,
    dataId: optionalNullToUndefined(z.string()),
    obj: ChatItemRoleSchema,
    value: z
      .array(
        z.preprocess(
          (item) => (isPlainRecord(item) ? item : {}),
          ChatItemInteractiveTailEntryReadSchema
        )
      )
      .optional()
      .catch(undefined)
  })
  .transform(({ _id, obj, ...rest }) => ({
    _id,
    obj,
    ...omitUndefinedFields(rest)
  }));
export type ChatItemInteractiveTailDTO = z.infer<typeof ChatItemInteractiveTailReadSchema>;

/** 仅含 `_id` 与 `value` 的窄 Read Schema（供辅助生成归档与 Workflow Builder 版本读取共用）。 */
export const ChatItemValueReadSchema = z.object({
  _id: EntityIdSchema,
  value: nullishToDefault(z.array(z.unknown()), () => [])
});
export type ChatItemValueDTO = z.infer<typeof ChatItemValueReadSchema>;

/** Workflow Builder 版本归档列表窄 Read Schema（仅投影 `_id`/`dataId`/`value`）。 */
export const ChatItemWorkflowBuilderVersionItemReadSchema = z.object({
  _id: EntityIdSchema,
  dataId: z.string(),
  value: nullishToDefault(z.array(z.unknown()), () => [])
});
export type ChatItemWorkflowBuilderVersionItemDTO = z.infer<
  typeof ChatItemWorkflowBuilderVersionItemReadSchema
>;

/**
 * 动态受控投影历史读模型 Schema：
 * - 未投影的字段严格保持缺失（经 `omitUndefinedFields` 不产出显式 `undefined` 键，
 *   确保如 `field: 'obj'` 不被虚构 `value: []`）；
 * - 可选展示/扩展字段独立容错降级，绝不因历史脏值在 `parseList` 静默丢弃整条对话消息；
 * - 保留 `adminFeedback`、`value` 与 `responseData` 原始形态交由上层读边界执行兼容归一化。
 */
export const ChatItemProjectedReadSchema = z
  .object({
    _id: EntityIdSchema,
    dataId: optionalNullToUndefined(z.string()).catch(undefined),
    // 保留“未投影该字段（缺键）”为 optional，但已投影且非法的角色/内容外壳不再 .catch(undefined)，
    // 让 parseList 按 Warn & Skip 隔离单条损坏行，避免残缺外壳流入上层触发整会话 500。
    obj: ChatItemRoleSchema.optional(),
    value: z.array(z.unknown()).optional(),
    memories: PlainRecordSchema.optional().catch(undefined),
    adminFeedback: z.unknown().optional(),
    userGoodFeedback: z.string().nullish().catch(undefined),
    userBadFeedback: z.string().nullish().catch(undefined),
    time: PersistedDateSchema.optional().catch(undefined),
    hideInUI: z.boolean().optional().catch(undefined),
    durationSeconds: z.number().optional().catch(undefined),
    errorMsg: z.string().optional().catch(undefined),
    customFeedbacks: LooseStringArrayReadSchema.optional().catch(undefined),
    isFeedbackRead: z.boolean().optional().catch(undefined),
    deleteTime: PersistedDateSchema.nullish().catch(undefined),
    citeCollectionIds: StringifiedIdArrayReadSchema.optional().catch(undefined),
    responseData: z.array(z.unknown()).nullish().catch(undefined)
  })
  .transform(({ _id, ...rest }) => ({
    _id,
    ...omitUndefinedFields(rest)
  }));
export type ChatItemProjectedDTO = z.infer<typeof ChatItemProjectedReadSchema>;

/** 单会话 AI 反馈计数聚合结果 Schema。 */
export const ChatItemFeedbackStatsReadSchema = z.object({
  goodFeedbackCount: nullishToDefault(z.number().finite(), 0),
  badFeedbackCount: nullishToDefault(z.number().finite(), 0),
  unreadGoodFeedbackCount: nullishToDefault(z.number().finite(), 0),
  unreadBadFeedbackCount: nullishToDefault(z.number().finite(), 0)
});
export type ChatItemFeedbackStatsDTO = z.infer<typeof ChatItemFeedbackStatsReadSchema>;

/** 应用日志分页统计聚合行 Schema。 */
export const ChatItemAppLogPageStatsRowSchema = z.object({
  _id: z.string(),
  messageCount: nullishToDefault(z.number().finite(), 0),
  totalResponseTime: nullishToDefault(z.number().finite(), 0),
  aiMessageCount: nullishToDefault(z.number().finite(), 0),
  adminMark: nullishToDefault(z.number().finite(), 0),
  goodFeedback: nullishToDefault(z.number().finite(), 0),
  badFeedback: nullishToDefault(z.number().finite(), 0),
  customFeedback: nullishToDefault(z.number().finite(), 0),
  totalPointsFromChatItem: nullishToDefault(z.number().finite(), 0)
});
export type ChatItemAppLogPageStatsDTO = z.infer<typeof ChatItemAppLogPageStatsRowSchema>;

/** 应用日志流式导出批量统计聚合行 Schema（宽容保留历史原始载荷与 ID 字符串，防导出丢行）。 */
export const ChatItemAppLogExportStatsRowSchema = z
  .object({
    _id: z.string(),
    messageCount: nullishToDefault(z.number().finite(), 0),
    totalResponseTime: z.number().finite().optional().catch(undefined),
    aiMessageCount: z.number().finite().optional().catch(undefined),
    totalPointsFromChatItem: z.number().finite().optional().catch(undefined),
    chatDetails: nullishToDefault(
      z.array(
        z.object({
          id: TolerantEntityIdStringSchema,
          value: z.unknown()
        })
      ),
      () => []
    ),
    userGoodFeedbackItems: z
      .array(
        z.object({
          _id: TolerantEntityIdStringSchema,
          userGoodFeedback: z.unknown()
        })
      )
      .optional(),
    userBadFeedbackItems: z
      .array(
        z.object({
          _id: TolerantEntityIdStringSchema,
          userBadFeedback: z.unknown()
        })
      )
      .optional(),
    customFeedbackItems: z
      .array(
        z.object({
          _id: TolerantEntityIdStringSchema,
          customFeedbacks: z.unknown()
        })
      )
      .optional(),
    markItems: z
      .array(
        z.object({
          _id: TolerantEntityIdStringSchema,
          adminFeedback: z.unknown()
        })
      )
      .optional()
  })
  .transform(({ _id, messageCount, chatDetails, ...rest }) => ({
    _id,
    messageCount,
    chatDetails,
    ...omitUndefinedFields(rest)
  }));
export type ChatItemAppLogExportStatsDTO = z.infer<typeof ChatItemAppLogExportStatsRowSchema>;

/** 新建聊天消息写契约（严格校验必填租户/来源/角色，不严于已发布 API 载荷）。 */
export const CreateChatItemWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  userId: EntityIdStringSchema.optional(),
  sourceType: ChatSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: ChatIdSchema.min(1),
  dataId: z.string().min(1).optional(),
  time: PersistedDateSchema.optional(),
  hideInUI: z.boolean().optional(),
  obj: ChatItemRoleSchema,
  value: z.array(PlainRecordSchema).optional(),
  memories: PlainRecordSchema.optional(),
  errorMsg: z.string().optional(),
  durationSeconds: z.number().optional(),
  citeCollectionIds: z.array(z.string()).optional(),
  userGoodFeedback: z.string().nullish(),
  userBadFeedback: z.string().nullish(),
  customFeedbacks: z.array(z.string()).optional(),
  adminFeedback: PlainRecordSchema.optional(),
  isFeedbackRead: z.boolean().optional(),
  deleteTime: PersistedDateSchema.nullable().optional()
});
export type CreateChatItemWriteInput = z.input<typeof CreateChatItemWriteSchema>;

/** 完成预创建轮次写契约（仅 `$set` 显式传入的非 `undefined` 字段，不覆写未传入字段）。 */
export const FinalizeChatItemWriteSchema = z.object({
  dataId: z.string().min(1).optional(),
  hideInUI: z.boolean().optional(),
  value: z.array(PlainRecordSchema).optional(),
  memories: PlainRecordSchema.optional(),
  errorMsg: z.string().optional(),
  durationSeconds: z.number().optional(),
  citeCollectionIds: z.array(z.string()).optional(),
  userGoodFeedback: z.string().nullish(),
  userBadFeedback: z.string().nullish(),
  customFeedbacks: z.array(z.string()).optional(),
  adminFeedback: PlainRecordSchema.optional(),
  isFeedbackRead: z.boolean().optional()
});
export type FinalizeChatItemWriteInput = z.input<typeof FinalizeChatItemWriteSchema>;

/** 交互续跑原位更新 AI 消息写契约（仅更新本次实际变更的字段）。 */
export const UpdateInteractiveChatItemWriteSchema = z.object({
  value: z.array(PlainRecordSchema),
  durationSeconds: z.number(),
  customFeedbacks: z.array(z.string()).optional(),
  citeCollectionIds: z.array(z.string()).optional(),
  memories: PlainRecordSchema.optional()
});
export type UpdateInteractiveChatItemWriteInput = z.input<
  typeof UpdateInteractiveChatItemWriteSchema
>;

/** 用户赞踩反馈写契约（保留 `undefined` 清除 / `null` 显式置空 / 字符串写入三态）。 */
export const UpdateUserFeedbackWriteSchema = z.object({
  userGoodFeedback: z.string().nullish(),
  userBadFeedback: z.string().nullish()
});
export type UpdateUserFeedbackWriteInput = z.input<typeof UpdateUserFeedbackWriteSchema>;

/** 尾部旧版交互卡下标级补丁项（`interactive: null` 表示删除该下标的非法交互字段）。 */
export const ChatItemInteractiveEntryPatchSchema = z.object({
  index: z.number().int().nonnegative(),
  interactive: PersistedInteractiveCardWriteSchema.nullable()
});
export type ChatItemInteractiveEntryPatch = z.input<typeof ChatItemInteractiveEntryPatchSchema>;

/** 交互卡片原子状态流转写契约。 */
export const UpdateInteractiveCardStatusWriteSchema = z.object({
  interruptIds: z.array(z.string().min(1)),
  fromStatus: InteractiveCardStatusWriteSchema,
  toStatus: InteractiveCardStatusWriteSchema
});

export type ChatItemSourceScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
};

export type ChatItemChatScope = ChatItemSourceScope & {
  chatId: string;
};

export type ChatItemOwnerFilter = {
  teamId?: string;
  tmbId?: string;
};

export type ChatItemIdRange = {
  gt?: string;
  gte?: string;
  lt?: string;
  lte?: string;
};

export type ChatItemRepository = {
  /** 有序批量创建聊天消息，按输入顺序返回新建记录的 `_id` 与 `dataId`。 */
  createMany: (
    params: {
      items: readonly CreateChatItemWriteInput[];
    } & DbWriteOptions
  ) => Promise<ChatItemRefDTO[]>;

  /** 批量软删除指定 `dataIds` 的聊天消息（写入 `deleteTime`）。 */
  softDeleteByDataIds: (
    params: ChatItemChatScope & {
      dataIds: readonly string[];
      deleteTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /**
   * 按来源硬删除聊天消息：
   * - 省略 `chatIds` 时执行整源删除；
   * - 显式传入 `chatIds` 时按分片删除；`chatIds: []` 严格 no-op 返回 `0`。
   */
  deleteBySource: (
    params: ChatItemSourceScope & {
      /** 指定时只删一页实际记录，调用方负责继续清理。 */
      limit?: number;
      chatIds?: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 批量改写会话下全部消息的 `chatId`（用于外链 `/reset` 重置会话）。 */
  reassignChatId: (
    params: ChatItemSourceScope & {
      fromChatId: string;
      toChatId: string;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 检查指定 `dataIds` 在会话内是否已存在（含已软删除记录），命中返回首个已存在的 `dataId`。 */
  findExistingDataId: (
    params: ChatItemChatScope & {
      dataIds: readonly string[];
      obj?: ChatRoleEnum;
    } & DbReadOptions
  ) => Promise<string | null>;

  /** 按 `dataId` 与角色查询未软删除消息的最小引用（`_id` + `dataId`）。 */
  findActiveRefByDataId: (
    params: ChatItemChatScope & {
      dataId: string;
      obj: ChatRoleEnum;
    } & DbReadOptions
  ) => Promise<ChatItemRefDTO | null>;

  /** 按 `dataId` 查询消息创建时间（不限角色与软删状态，供引用时间过滤使用）。 */
  findTimeByDataId: (
    params: ChatItemChatScope & {
      dataId: string;
    } & DbReadOptions
  ) => Promise<ChatItemTimeDTO | null>;

  /** 按 `dataId` 查询 AI 消息的历史内联 `responseData`（精确区分字段缺失与空数组/`null`，支持 `mode: 'quoteAuth'` 窄投影）。 */
  findAiInlineResponseByDataId: (
    params: ChatItemChatScope & {
      dataId: string;
      mode?: ChatItemInlineResponseReadMode;
    } & DbReadOptions
  ) => Promise<ChatItemInlineResponseDTO | null>;

  /** 按 `dataId` 查询 AI 消息当前赞踩反馈（供更新用户反馈前计算统计差值）。 */
  findAiUserFeedbackByDataId: (
    params: ChatItemChatScope & {
      dataId: string;
    } & DbReadOptions
  ) => Promise<ChatItemUserFeedbackDTO | null>;

  /** 按主键查询聊天日志推送所需的最小字段集。 */
  findLogPushItemById: (
    params: {
      id: string;
    } & DbReadOptions
  ) => Promise<ChatItemLogPushDTO | null>;

  /** 查询待原位合并的活跃 AI 消息（仅投影交互续跑实际读写的字段）。 */
  findActiveAiForInteractiveUpdate: (
    params: ChatItemChatScope & {
      dataId: string;
    } & DbReadOptions
  ) => Promise<ChatItemInteractiveUpdateDTO | null>;

  /** 查询会话最新一条未软删除消息的交互子字段（供定格升级前无 status 旧卡使用）。 */
  findLatestActiveInteractiveTail: (
    params: ChatItemChatScope & DbReadOptions
  ) => Promise<ChatItemInteractiveTailDTO | null>;

  /** 按完整成员归属作用域查询单条未软删除消息的 `_id` 与 `value`。 */
  findActiveValueByScope: (
    params: ChatItemChatScope & {
      teamId: string;
      tmbId: string;
      dataId: string;
      obj: ChatRoleEnum;
    } & DbReadOptions
  ) => Promise<ChatItemValueDTO | null>;

  /** 统计会话内消息总数（按 `includeDeleted` 控制是否排除软删除记录）。 */
  countByChat: (
    params: ChatItemChatScope & {
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<number>;

  /** 按 `dataId`（及可选角色）定位锚点记录；省略 `fields` 时仅投影 `_id`。 */
  findByDataId: (
    params: ChatItemChatScope & {
      dataId: string;
      obj?: ChatRoleEnum;
      includeDeleted?: boolean;
      fields?: readonly ChatItemSelectableField[];
    } & DbReadOptions
  ) => Promise<ChatItemProjectedDTO | null>;

  /**
   * 查询会话内最新一条携带非 `displayOnly` `contextCheckpoint` 的 AI 消息（对齐 Phase 1B `has_context_checkpoint` 语义）。
   * 省略 `fields` 时仅投影 `_id`。
   */
  findLatestContextCheckpoint: (
    params: ChatItemChatScope &
      ChatItemOwnerFilter & {
        includeDeleted?: boolean;
        fields?: readonly ChatItemSelectableField[];
      } & DbReadOptions
  ) => Promise<ChatItemProjectedDTO | null>;

  /**
   * 查询会话内最新一条携带非 `displayOnly` `plan`（含 `plan: null` 清除标记）的 AI 消息（对齐 Phase 1B `has_plan` 语义）。
   */
  findLatestPlan: (
    params: ChatItemChatScope &
      ChatItemOwnerFilter & {
        includeDeleted?: boolean;
        fields: readonly ChatItemSelectableField[];
      } & DbReadOptions
  ) => Promise<ChatItemProjectedDTO | null>;

  /** 按受控投影字段与 `_id` 区间/排序/分页条件读取会话消息列表（不人为钳制无界或大窗口上限）。 */
  listByChat: (
    params: ChatItemChatScope &
      ChatItemOwnerFilter & {
        includeDeleted?: boolean;
        fields: readonly ChatItemSelectableField[];
        sortDirection: 'asc' | 'desc';
        idRange?: ChatItemIdRange;
        offset?: number;
        limit?: number;
      } & DbReadOptions
  ) => Promise<ChatItemProjectedDTO[]>;

  /** 查找同 `dataId` 配对角色在锚点之前或之后的最近一条消息 `_id`（用于完整轮次边界补齐）。 */
  findPairedIdByDataIdAndRole: (
    params: ChatItemChatScope & {
      includeDeleted?: boolean;
      dataId: string;
      obj: ChatRoleEnum;
      direction: 'before' | 'after';
      anchorId: string;
    } & DbReadOptions
  ) => Promise<string | null>;

  /** 判断在锚点 `_id` 之前或之后是否存在更多消息（可选限定角色与删除状态）。 */
  existsInIdDirection: (
    params: ChatItemChatScope & {
      includeDeleted?: boolean;
      obj?: ChatRoleEnum;
      direction: 'before' | 'after';
      anchorId: string;
    } & DbReadOptions
  ) => Promise<boolean>;

  /** 按 `dataIds` 批量读取会话消息并按 `_id` 升序返回。 */
  listByDataIds: (
    params: ChatItemChatScope &
      ChatItemOwnerFilter & {
        includeDeleted?: boolean;
        dataIds: readonly string[];
        fields: readonly ChatItemSelectableField[];
      } & DbReadOptions
  ) => Promise<ChatItemProjectedDTO[]>;

  /** 读取 Workflow Builder 任务关联的原始需求/预览消息及对应取消/提交回执，按 `_id` 升序返回。 */
  listWorkflowBuilderTaskReferenceItems: (
    params: ChatItemChatScope & {
      teamId: string;
      tmbId: string;
      referenceDataIds: readonly string[];
      toolFunctionNames: readonly string[];
      taskId: string;
      fields: readonly ChatItemSelectableField[];
    } & DbReadOptions
  ) => Promise<ChatItemProjectedDTO[]>;

  /** 原位更新预创建的 Human/AI 占位记录并仅返回更新后的 `_id`。 */
  finalizePreparedItem: (
    params: ChatItemChatScope & {
      dataId: string;
      obj: ChatRoleEnum;
      data: FinalizeChatItemWriteInput;
    } & DbWriteOptions
  ) => Promise<string | null>;

  /** 标记指定 AI 消息的错误信息；可选在空占位上回填已过审的部分流式内容（已有非空 value 时绝不覆盖）。 */
  setAiErrorMsg: (
    params: ChatItemChatScope & {
      dataId: string;
      errorMsg: string;
      partialValue?: FinalizeChatItemWriteInput['value'];
    } & DbWriteOptions
  ) => Promise<boolean>;

  /**
   * 原位原子更新交互续跑合并后的 AI 消息字段（仅写入本次变更字段）：
   * - `expectedVersion` 为非负整数时原子校验并递增版本；
   * - `expectedVersion` 为 `null` 时仅匹配未带版本号的历史记录并初始化版本为 `1`；
   * - 版本冲突或记录已被硬删除时返回 `false`。
   */
  updateInteractiveAiItem: (
    params: {
      id: string;
      expectedVersion: number | null;
      data: UpdateInteractiveChatItemWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按 `value` 下标原子写回或移除旧版交互卡（保留同元素其余兄弟字段）。 */
  patchValueInteractiveEntries: (
    params: {
      id: string;
      updates: readonly ChatItemInteractiveEntryPatch[];
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按 `aiChatItemDataId` 与 `interruptIds` 原子推进持久化交互卡片状态。 */
  updateInteractiveCardStatus: (
    params: ChatItemChatScope & {
      aiChatItemDataId: string;
      interruptIds: readonly string[];
      fromStatus: InteractiveCardStatus;
      toStatus: InteractiveCardStatus;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新指定 AI 消息的管理员标注反馈。 */
  updateAdminFeedback: (
    params: ChatItemChatScope & {
      dataId: string;
      adminFeedback: AdminFbkType;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新或清除指定 AI 消息的用户赞踩反馈（保留 `undefined` / `null` / 字符串三态）。 */
  updateUserFeedback: (
    params: ChatItemChatScope & {
      dataId: string;
      userGoodFeedback?: string | null;
      userBadFeedback?: string | null;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新指定 AI 消息的反馈已读状态。 */
  updateFeedbackReadStatus: (
    params: ChatItemChatScope & {
      dataId: string;
      isRead: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 原子移除指定 AI 消息 `customFeedbacks` 数组中目标下标元素并清理空洞（兼容历史非数组/null）。 */
  removeCustomFeedbackAtIndex: (
    params: ChatItemChatScope & {
      dataId: string;
      index: number;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 查询会话中已绑定 `workflowBuilderVersion` 的活跃 AI 消息，按 `_id` 倒序返回。 */
  listActiveWorkflowBuilderVersionItems: (
    params: ChatItemChatScope & {
      teamId?: string;
      tmbId: string;
      limit?: number;
    } & DbReadOptions
  ) => Promise<ChatItemWorkflowBuilderVersionItemDTO[]>;

  /** 原子 CAS：仅在目标 AI 消息尚未包含 `workflowBuilderVersion` 时将版本元数据前置插入 `value[0]`。 */
  prependWorkflowBuilderVersionIfAbsent: (
    params: ChatItemChatScope & {
      tmbId: string;
      dataId: string;
      version: WorkflowBuilderVersion;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 原子 CAS：仅在目标版本 `checksum` 匹配且尚未写入 `appliedAt` 时原位更新该版本条目。 */
  commitWorkflowBuilderVersionApplied: (
    params: {
      id: string;
      checksum: string;
      appliedVersion: WorkflowBuilderVersion;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按反馈筛选条件按时间升序返回匹配的 `dataId` 列表及总数。 */
  listFeedbackDataIds: (
    params: ChatItemChatScope & {
      feedbackType: ChatItemFeedbackFilterType;
      unreadOnly?: boolean;
    } & DbReadOptions
  ) => Promise<{ total: number; dataIds: string[] }>;

  /** 聚合统计单会话 AI 消息的赞/踩及未读反馈数量。 */
  aggregateFeedbackStats: (
    params: ChatItemChatScope & DbReadOptions
  ) => Promise<ChatItemFeedbackStatsDTO>;

  /** 校验目标知识库集合列表是否均被该会话最近 N 条（默认 50）AI 消息的 `citeCollectionIds` 引用。 */
  areCollectionsCitedInLatestAiItems: (
    params: ChatItemChatScope & {
      collectionIds: readonly string[];
      limit?: number;
    } & DbReadOptions
  ) => Promise<boolean>;

  /** 按会话批量聚合应用日志分页所需的消息数、响应耗时、反馈数与历史内联积分。 */
  aggregateAppLogPageStats: (
    params: ChatItemSourceScope & {
      chatIds: readonly string[];
    } & DbReadOptions
  ) => Promise<Map<string, ChatItemAppLogPageStatsDTO>>;

  /** 按导出列按需批量聚合应用日志导出所需的对话明细、反馈、响应耗时与历史内联积分。 */
  aggregateAppLogExportStats: (
    params: ChatItemSourceScope & {
      chatIds: readonly string[];
      needResponseTime: boolean;
      needPoints: boolean;
      needFeedback: boolean;
      needCustomFeedback: boolean;
      needAnnotated: boolean;
    } & DbReadOptions
  ) => Promise<Map<string, ChatItemAppLogExportStatsDTO>>;
};
