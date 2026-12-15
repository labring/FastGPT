import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  AppModelIssueSchema,
  appReplaceableModelTypes,
  modelIssueStatuses,
  type AppModelIssue
} from '@fastgpt/global/core/ai/model/issue';
import { AppTypeEnum, type AppListSortEnum } from '@fastgpt/global/core/app/constants';
import {
  NullableDisplayStringSchema,
  nullishToDefault,
  omitUndefinedFields,
  OptionalDisplayStringSchema,
  OptionalEntityIdSchema,
  PersistedDateSchema
} from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 应用类型严格枚举（决定目录树归属、hidden 特殊权限与分发分支，不可静默降级）。 */
const AppTypeWriteSchema = strictEnum(AppTypeEnum, {
  reason: '应用类型决定目录树归属、hidden 特殊权限与版本/工具分发分支，不可静默降级'
});

/** 应用存储版本严格枚举（写路径定位字段，不可静默降级）。 */
const AppVersionWriteSchema = strictEnum(['v1', 'v2'] as const, {
  reason: '应用存储版本决定旧工作流兼容读取分支，不可静默降级'
});

/** 非数组普通对象宽容归一化（历史兼容字段非对象时回退 `undefined`）。 */
const TolerantLegacyRecordReadSchema = z
  .custom<Record<string, unknown> | undefined>(() => true)
  .optional()
  .transform((value): Record<string, unknown> | undefined =>
    isPlainRecord(value) ? value : undefined
  );

/** 历史数组宽容归一化（非数组时回退 `undefined`）。 */
const TolerantLegacyArrayReadSchema = z
  .custom<unknown[] | undefined>(() => true)
  .optional()
  .transform((value): unknown[] | undefined => (Array.isArray(value) ? value : undefined));

/** 展示用必填名称容错归一化：缺失或非字符串历史脏值降级为 `''`，避免列表分页或审计补查丢行。 */
const TolerantDisplayNameSchema = z
  .custom<string>(() => true)
  .optional()
  .transform((value): string => (typeof value === 'string' ? value : ''));

export type AppPluginDataDTO = {
  nodeVersion?: string;
  pluginUniId?: string;
  apiSchemaStr?: string;
  customHeaders?: string;
};

const AppPluginDataReadSchema = z
  .custom<AppPluginDataDTO | undefined>(() => true)
  .optional()
  .transform((value): AppPluginDataDTO | undefined => {
    if (!isPlainRecord(value)) {
      return undefined;
    }
    return omitUndefinedFields({
      nodeVersion: typeof value.nodeVersion === 'string' ? value.nodeVersion : undefined,
      pluginUniId: typeof value.pluginUniId === 'string' ? value.pluginUniId : undefined,
      apiSchemaStr: typeof value.apiSchemaStr === 'string' ? value.apiSchemaStr : undefined,
      customHeaders: typeof value.customHeaders === 'string' ? value.customHeaders : undefined
    });
  });

export type AppScheduledTriggerConfigDTO = {
  cronString: string;
  timezone: string;
  defaultPrompt: string;
};

/** 兼容读路径上的定时触发配置：缺失或非合法对象时归约为 `undefined`，避免脏定时配置阻断普通读写。 */
const AppScheduledTriggerConfigReadSchema = z
  .custom<AppScheduledTriggerConfigDTO | undefined>(() => true)
  .optional()
  .transform((value): AppScheduledTriggerConfigDTO | undefined => {
    if (!isPlainRecord(value)) {
      return undefined;
    }
    if (typeof value.cronString !== 'string' || typeof value.timezone !== 'string') {
      return undefined;
    }
    return {
      cronString: value.cronString,
      timezone: value.timezone,
      defaultPrompt: typeof value.defaultPrompt === 'string' ? value.defaultPrompt : ''
    };
  });

/**
 * 定时触发器扫描保留的原始配置形态：
 * 保留非字符串或缺失 `timezone`/`cronString` 以便调度器精确诊断 `invalidField` 并摘除坏记录的 `scheduledTriggerNextTime`。
 */
export type AppScheduledTriggerRawConfig = {
  cronString?: unknown;
  timezone?: unknown;
  defaultPrompt?: unknown;
};

const AppScheduledTriggerRawConfigReadSchema = z
  .custom<AppScheduledTriggerRawConfig | undefined>(() => true)
  .optional()
  .transform((value): AppScheduledTriggerRawConfig | undefined => {
    if (!isPlainRecord(value)) {
      return undefined;
    }
    return omitUndefinedFields({
      cronString: value.cronString,
      timezone: value.timezone,
      defaultPrompt: value.defaultPrompt
    });
  });

/**
 * App 领域完整读模型契约：
 * - 统一将实体 ID 归一为小写 24-hex 字符串；
 * - 保留 `avatar`/`createTime`/`updateTime`/`inheritPermission` 的可选原语义（不虚构默认头像、1970 时间或默认布尔）；
 * - `deleteTime` 保留 `Date | null | undefined` 原态，供调用方按旧语义判空。
 */
export const AppReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: EntityIdSchema.nullish().transform((value): string | null => value ?? null),
  ancestorIds: optionalNullToUndefined(z.array(EntityIdSchema)),
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  type: AppTypeWriteSchema,
  version: optionalFallbackEnum(['v1', 'v2'] as const),
  name: z.string(),
  avatar: OptionalDisplayStringSchema,
  intro: nullishToDefault(z.string(), ''),
  templateId: OptionalDisplayStringSchema,
  updateTime: PersistedDateSchema.nullish(),
  createTime: optionalNullToUndefined(PersistedDateSchema),
  modules: TolerantLegacyArrayReadSchema,
  edges: TolerantLegacyArrayReadSchema,
  chatConfig: TolerantLegacyRecordReadSchema,
  resourceRefs: TolerantLegacyRecordReadSchema,
  pluginData: AppPluginDataReadSchema,
  scheduledTriggerConfig: AppScheduledTriggerConfigReadSchema,
  scheduledTriggerNextTime: optionalNullToUndefined(PersistedDateSchema),
  publishedVersionId: OptionalEntityIdSchema,
  inheritPermission: optionalNullToUndefined(z.boolean()),
  favourite: optionalNullToUndefined(z.boolean()),
  quick: optionalNullToUndefined(z.boolean()),
  isPinned: optionalNullToUndefined(z.boolean()),
  pinnedAt: optionalNullToUndefined(PersistedDateSchema),
  defaultPermission: optionalNullToUndefined(z.number()),
  inited: optionalNullToUndefined(z.boolean()),
  deleteTime: PersistedDateSchema.nullish()
});
export type AppDTO = z.infer<typeof AppReadSchema>;

/** `AppDTO` 的合法领域字段白名单（派生自 `AppReadSchema`）。 */
export const AppFieldNames: readonly (keyof AppDTO)[] = Object.freeze([
  ...AppReadSchema.keyof().options
]);
export type AppField = (typeof AppFieldNames)[number];

/** 局部字段投影读模型（严格校验主键 `_id`，其余按选中字段走 `AppReadSchema` 归一化）。 */
export const AppPartialReadSchema = AppReadSchema.partial().required({ _id: true });
export type AppPartialDTO = z.infer<typeof AppPartialReadSchema>;

/** 仅含主键的窄 Read Schema（用于存在性/删除校验，隔离无关脏字段）。 */
export const AppIdReadSchema = AppReadSchema.pick({ _id: true });

/** 团队作用域窄视图（用于沙箱 source 校验；历史无 `teamId` 脏行保留 `undefined` 由调用方拦截）。 */
export const AppTeamScopeReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: OptionalEntityIdSchema
});
export type AppTeamScopeDTO = z.infer<typeof AppTeamScopeReadSchema>;

/** 仅含类型的窄 Read Schema（用于会话记录与恢复流程判断是否为插件）。 */
export const AppTypeReadSchema = AppReadSchema.pick({
  _id: true,
  type: true
});
export type AppTypeDTO = z.infer<typeof AppTypeReadSchema>;

/** 仅含名称的窄 Read Schema。 */
export const AppNameReadSchema = AppReadSchema.pick({
  _id: true,
  name: true
});
export type AppNameDTO = z.infer<typeof AppNameReadSchema>;

/** 仅含作者 tmbId 的窄 Read Schema。 */
export const AppTmbIdReadSchema = AppReadSchema.pick({
  _id: true,
  tmbId: true
});
export type AppTmbIdDTO = z.infer<typeof AppTmbIdReadSchema>;

/** 仅含发布指针的窄 Read Schema。 */
export const AppPublishedPointerReadSchema = AppReadSchema.pick({
  _id: true,
  publishedVersionId: true
});
export type AppPublishedPointerDTO = z.infer<typeof AppPublishedPointerReadSchema>;

/** 资源树权限同步窄视图（仅 `_id`/`parentId`/`inheritPermission`，配合 strict 模式读取）。 */
export const AppTreeNodeReadSchema = AppReadSchema.pick({
  _id: true,
  parentId: true,
  inheritPermission: true
});
export type AppTreeNodeDTO = z.infer<typeof AppTreeNodeReadSchema>;

/** 目录父链窄视图（仅 `_id`/`parentId`）。 */
export const AppParentLinkReadSchema = AppReadSchema.pick({
  _id: true,
  parentId: true
});
export type AppParentLinkDTO = z.infer<typeof AppParentLinkReadSchema>;

/** 目录深度/树归属与可见子节点计算窄视图（仅 `_id`/`parentId`/`type`，`type` 容忍历史未知枚举以在深度校验和列表合并中跳过非目录叶子）。 */
export const AppFolderStructureNodeReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: EntityIdSchema.nullish().transform((value): string | null => value ?? null),
  type: fallbackEnum(AppTypeEnum)
});
export type AppFolderStructureNodeDTO = z.infer<typeof AppFolderStructureNodeReadSchema>;

/** 目录面包屑窄视图（仅 `_id`/`parentId`/`name`）。 */
export const AppFolderPathNodeReadSchema = AppReadSchema.pick({
  _id: true,
  parentId: true,
  name: true
});
export type AppFolderPathNodeDTO = z.infer<typeof AppFolderPathNodeReadSchema>;

/** 可见目录作用域窄视图（仅 `_id`/`parentId`/`type`/`ancestorIds`）。 */
export const AppFolderScopeNodeReadSchema = AppReadSchema.pick({
  _id: true,
  parentId: true,
  type: true,
  ancestorIds: true
});
export type AppFolderScopeNodeDTO = z.infer<typeof AppFolderScopeNodeReadSchema>;

/** 基础展示信息窄视图（`_id`/`name`/`avatar`）。 */
export const AppBasicInfoReadSchema = z.object({
  _id: EntityIdSchema,
  name: TolerantDisplayNameSchema,
  avatar: OptionalDisplayStringSchema
});
export type AppBasicInfoDTO = z.infer<typeof AppBasicInfoReadSchema>;

/** 精选列表与匿名分享页摘要窄视图（`_id`/`name`/`avatar`/`intro`）。 */
export const AppFavouriteSummaryReadSchema = z.object({
  _id: EntityIdSchema,
  name: TolerantDisplayNameSchema,
  avatar: OptionalDisplayStringSchema,
  intro: nullishToDefault(z.string(), '')
});
export type AppFavouriteSummaryDTO = z.infer<typeof AppFavouriteSummaryReadSchema>;

/** 名称与软删除状态窄视图（`getAppNameAndDeletedMap` 专用，保留旧 `deleteTime != null` 非空语义而不校验或虚构日期）。 */
export const AppNameAndDeletedReadSchema = z
  .object({
    _id: EntityIdSchema,
    name: TolerantDisplayNameSchema,
    deleteTime: z.unknown().optional()
  })
  .transform(({ _id, name, deleteTime }) => ({
    _id,
    name,
    deleted: deleteTime !== null && deleteTime !== undefined
  }));
export type AppNameAndDeletedDTO = z.infer<typeof AppNameAndDeletedReadSchema>;

/**
 * 审计补查与评测审计共用的 5 字段窄视图（隔离无关历史脏字段）：
 * `name`/`avatar`/`type` 容错归一化，`deleteTime` 按旧真值判定归约为 `deleted`，防止存活或历史脏日期记录丢行/抛错。
 */
export const AppAuditSummaryReadSchema = z
  .object({
    _id: EntityIdSchema,
    name: OptionalDisplayStringSchema,
    avatar: OptionalDisplayStringSchema,
    type: fallbackEnum(AppTypeEnum),
    deleteTime: z.unknown().optional()
  })
  .transform(({ _id, name, avatar, type, deleteTime }) => ({
    _id,
    name,
    avatar,
    type,
    deleted: Boolean(deleteTime)
  }));
export type AppAuditSummaryDTO = z.infer<typeof AppAuditSummaryReadSchema>;

/** 成员离职转移使用的 4 字段窄视图（`deleteTime` 保留旧 `!= null` 非空标记判定以排除通知而不阻断整次转移，`type`/`name` 容忍历史未知值）。 */
export const AppTransferItemReadSchema = z
  .object({
    _id: EntityIdSchema,
    name: TolerantDisplayNameSchema,
    type: fallbackEnum(AppTypeEnum),
    deleteTime: z.unknown().optional()
  })
  .transform(({ _id, name, type, deleteTime }) => ({
    _id,
    name,
    type,
    deleted: deleteTime !== null && deleteTime !== undefined
  }));
export type AppTransferItemDTO = z.infer<typeof AppTransferItemReadSchema>;

/** 所有权映射与转移使用的窄视图（`_id`/`tmbId`；保留缺失或无效 `tmbId` 的历史节点为 `undefined`，不阻断子树遍历与团队级转主，由调用方按原所有者谓词过滤）。 */
export const AppOwnerRefReadSchema = z.object({
  _id: EntityIdSchema,
  tmbId: OptionalEntityIdSchema
});
export type AppOwnerRefDTO = z.infer<typeof AppOwnerRefReadSchema>;

/**
 * 分页/常规列表窄视图：
 * 保持 `type` 容错降级与展示字段宽容解析，确保分片/分页列表不因历史脏行导致 `list.length < total`。
 */
export const AppListItemReadSchema = z
  .object({
    _id: EntityIdSchema,
    parentId: EntityIdSchema.nullish().transform((value): string | null => value ?? null),
    avatar: OptionalDisplayStringSchema,
    type: fallbackEnum(AppTypeEnum),
    name: TolerantDisplayNameSchema,
    intro: nullishToDefault(z.string(), ''),
    tmbId: EntityIdSchema,
    createTime: optionalNullToUndefined(PersistedDateSchema),
    updateTime: PersistedDateSchema.nullish(),
    pluginData: AppPluginDataReadSchema,
    inheritPermission: optionalNullToUndefined(z.boolean()),
    publishedVersionId: OptionalEntityIdSchema,
    isPinned: optionalNullToUndefined(z.boolean()),
    pinnedAt: optionalNullToUndefined(PersistedDateSchema)
  })
  .transform((row) => ({
    ...omitUndefinedFields({
      avatar: row.avatar,
      createTime: row.createTime,
      updateTime: row.updateTime,
      pluginData: row.pluginData,
      inheritPermission: row.inheritPermission,
      publishedVersionId: row.publishedVersionId,
      isPinned: row.isPinned,
      pinnedAt: row.pinnedAt
    }),
    _id: row._id,
    parentId: row.parentId,
    type: row.type,
    name: row.name,
    intro: row.intro,
    tmbId: row.tmbId
  }));
export type AppListItemDTO = z.infer<typeof AppListItemReadSchema>;

/** 管理端应用检索页窄视图（`_id`/`name`/`intro`/`tmbId`/`teamId`，`intro` 保留缺省、`null` 与字符串三态以匹配旧 `.lean()` 透传语义）。 */
export const AppAdminSearchItemReadSchema = z
  .object({
    _id: EntityIdSchema,
    name: TolerantDisplayNameSchema,
    intro: NullableDisplayStringSchema,
    tmbId: EntityIdSchema,
    teamId: EntityIdSchema
  })
  .transform(({ _id, name, intro, tmbId, teamId }) => ({
    _id,
    name,
    tmbId,
    teamId,
    ...omitUndefinedFields({ intro })
  }));
export type AppAdminSearchItemDTO = z.infer<typeof AppAdminSearchItemReadSchema>;

/** 已发布应用资源反查摘要窄视图（`resourceLookup.ts` 专用，对历史未知 `type`/缺失 `name` 容错避免误漏统计）。 */
export const AppPublishedLookupSummaryReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: EntityIdSchema.nullish().transform((value): string | null => value ?? null),
  avatar: OptionalDisplayStringSchema,
  type: fallbackEnum(AppTypeEnum),
  name: TolerantDisplayNameSchema,
  intro: nullishToDefault(z.string(), ''),
  tmbId: EntityIdSchema,
  updateTime: PersistedDateSchema.nullish(),
  inheritPermission: optionalNullToUndefined(z.boolean()),
  publishedVersionId: OptionalEntityIdSchema
});
export type AppPublishedLookupSummaryDTO = z.infer<typeof AppPublishedLookupSummaryReadSchema>;

/** 已发布模型问题扫描使用的窄视图，保留 CAS 需要的更新时间。 */
export const AppModelIssueScanReadSchema = AppReadSchema.pick({
  _id: true,
  teamId: true,
  publishedVersionId: true
}).extend({
  // CAS 需要保留旧 BSON 值及字段缺失语义。
  updateTime: z.unknown().optional(),
  modelIssues: optionalNullToUndefined(AppModelIssueSchema.array())
});
export type AppModelIssueScanRow = z.infer<typeof AppModelIssueScanReadSchema>;

export const AppModelIssueCandidateReadSchema = AppPublishedLookupSummaryReadSchema.extend({
  type: AppTypeWriteSchema,
  // 工作台兼容历史 ISO 日期字符串，扫描 CAS 仍使用原始 BSON 值。
  updateTime: PersistedDateSchema.or(
    z.iso.datetime({ offset: true }).transform((value) => new Date(value))
  ).nullish(),
  modelIssues: optionalNullToUndefined(AppModelIssueSchema.array())
});
export type AppModelIssueCandidateDTO = z.infer<typeof AppModelIssueCandidateReadSchema>;

/** 写侧仅接受已知状态，软删除模型可以附带原始类型。 */
const AppModelIssueWriteSchema = z
  .object({
    modelId: z.string(),
    status: strictEnum(modelIssueStatuses, { reason: '问题状态决定可替换来源和修复方式' }),
    modelType: strictEnum(appReplaceableModelTypes, { reason: '模型类型决定替换目标' }).optional()
  })
  .refine(({ status, modelType }) => status === 'invalid' || modelType === undefined, {
    path: ['modelType'],
    message: 'Only invalid model issues store the model type'
  });

/** 定时触发器到期扫描窄视图（保留原始 `scheduledTriggerConfig` 以便识别非字符串/缺失字段并关闭触发）。 */
export const AppScheduledTriggerDueReadSchema = z.object({
  _id: EntityIdSchema,
  name: TolerantDisplayNameSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  publishedVersionId: OptionalEntityIdSchema,
  scheduledTriggerNextTime: optionalNullToUndefined(PersistedDateSchema),
  scheduledTriggerConfig: AppScheduledTriggerRawConfigReadSchema
});
export type AppScheduledTriggerDueDTO = z.infer<typeof AppScheduledTriggerDueReadSchema>;

/** 历史 MCP 子应用降级读取窄视图。 */
export const AppLegacyMcpChildReadSchema = z.object({
  _id: EntityIdSchema,
  name: OptionalDisplayStringSchema,
  intro: OptionalDisplayStringSchema,
  modules: TolerantLegacyArrayReadSchema
});
export type AppLegacyMcpChildDTO = z.infer<typeof AppLegacyMcpChildReadSchema>;

/** MCP 工具列表展示所需的 4 字段窄视图（隔离无关严格字段与工作流大字段）。 */
export const AppMcpSummaryReadSchema = z.object({
  _id: EntityIdSchema,
  name: TolerantDisplayNameSchema,
  intro: nullishToDefault(z.string(), ''),
  publishedVersionId: OptionalEntityIdSchema
});
export type AppMcpSummaryDTO = z.infer<typeof AppMcpSummaryReadSchema>;

/** 引用来源子树遍历窄视图（仅 `_id`/`type`/`deleteTime`，容忍未知历史应用类型并按旧真值语义归约 `deleted`）。 */
export const AppReferenceSourceNodeReadSchema = z
  .object({
    _id: EntityIdSchema,
    type: fallbackEnum(AppTypeEnum),
    deleteTime: z.unknown().optional()
  })
  .transform(({ _id, type, deleteTime }) => ({
    _id,
    type,
    deleted: Boolean(deleteTime)
  }));
export type AppReferenceSourceNodeDTO = z.infer<typeof AppReferenceSourceNodeReadSchema>;

/** 应用子树删除与异步清理窄视图（仅 `_id`/`type`/`avatar`，`type` 容忍历史未知枚举避免阻断整棵树软删/硬删）。 */
export const AppDeleteNodeReadSchema = z.object({
  _id: EntityIdSchema,
  type: fallbackEnum(AppTypeEnum),
  avatar: OptionalDisplayStringSchema
});
export type AppDeleteNodeDTO = z.infer<typeof AppDeleteNodeReadSchema>;

/** 发布版本并发锁元信息窄视图（仅 `_id`/`name`/`avatar`/`type`/`publishedVersionId`）。 */
export const AppPublishedMetaReadSchema = AppReadSchema.pick({
  _id: true,
  name: true,
  avatar: true,
  type: true,
  publishedVersionId: true
});
export type AppPublishedMetaDTO = z.infer<typeof AppPublishedMetaReadSchema>;

/** 发布锁宽容日期解析：仅保留有效 BSON Date，缺失/`null`/历史非 Date 值归一为 `undefined`，交调用方回退 0 毫秒并 CAS 写回有效日期。 */
const TolerantPersistedDateReadSchema = z
  .unknown()
  .optional()
  .transform((value): Date | undefined => {
    const parsed = PersistedDateSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  });

/** 发布版本原地清理并发锁窄视图（仅 `_id`/`publishedVersionId`/`updateTime`，隔离 `name`/`type` 与非 Date 历史 `updateTime`）。 */
export const AppPublishedLockReadSchema = z.object({
  _id: EntityIdSchema,
  publishedVersionId: OptionalEntityIdSchema,
  updateTime: TolerantPersistedDateReadSchema
});
export type AppPublishedLockDTO = z.infer<typeof AppPublishedLockReadSchema>;

/** 个人工作流工具列表窄视图。 */
export const AppWorkflowToolSummaryReadSchema = AppReadSchema.pick({
  _id: true,
  name: true,
  intro: true,
  tmbId: true,
  type: true,
  parentId: true,
  inheritPermission: true
});
export type AppWorkflowToolSummaryDTO = z.infer<typeof AppWorkflowToolSummaryReadSchema>;

/** 子树遍历严格视图映射（仅保留生产在用的 `'owner'` | `'referenceSource'` | `'deleteCleanup'` 窄视图）。 */
export type AppSubtreeNodeViewMap = {
  owner: AppOwnerRefDTO;
  referenceSource: AppReferenceSourceNodeDTO;
  deleteCleanup: AppDeleteNodeDTO;
};
export type AppSubtreeNodeView = keyof AppSubtreeNodeViewMap;

/** 列表查询中的目录父级作用域（DB 无关）。 */
export type AppListParentScope =
  | { kind: 'none' }
  | { kind: 'rootOnly' }
  | { kind: 'singleParent'; parentId: string }
  | { kind: 'parentIds'; parentIds: readonly string[] }
  | { kind: 'rootOrParentIds'; parentIds: readonly string[] };

/** 应用列表/分页统一查询过滤条件（DB 无关）。 */
export type AppListFilter = {
  teamId: string;
  types?: readonly AppTypeEnum[];
  excludeHidden?: boolean;
  tmbIds?: readonly string[];
  allowedIds?: readonly string[];
  appIds?: readonly string[];
  excludeAppId?: string;
  parentScope?: AppListParentScope;
  searchKey?: string;
};

/** 应用计数过滤条件（DB 无关）。 */
export type AppCountFilter = {
  teamId?: string;
  teamIds?: readonly string[];
  types?: readonly AppTypeEnum[];
};

const PluginDataWriteSchema = z
  .object({
    nodeVersion: z.string().optional(),
    pluginUniId: z.string().optional(),
    apiSchemaStr: z.string().optional(),
    customHeaders: z.string().optional()
  })
  .optional();

const ScheduledTriggerConfigWriteSchema = z.object({
  cronString: z.string(),
  timezone: z.string(),
  defaultPrompt: z.string()
});

/** 创建应用/文件夹写契约（保留 `parentId` 三态：`undefined` 走默认 `null`，`null` 显式置空，合法 ID 转主键）。 */
export const CreateAppWriteSchema = z.object({
  parentId: EntityIdStringSchema.nullable().optional(),
  ancestorIds: z.array(EntityIdStringSchema).optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  name: z.string(),
  type: AppTypeWriteSchema,
  version: AppVersionWriteSchema.optional(),
  avatar: z.string().optional(),
  intro: z.string().nullable().optional(),
  pluginData: PluginDataWriteSchema,
  templateId: z.string().optional(),
  inheritPermission: z.boolean().optional()
});
export type CreateAppWriteInput = z.input<typeof CreateAppWriteSchema>;

/** 局部更新应用元数据写契约（`ignoreUndefined: true`，仅更新传入的字段）。 */
export const UpdateAppMetadataWriteSchema = z.object({
  name: z.string().optional(),
  type: AppTypeWriteSchema.optional(),
  avatar: z.string().optional(),
  intro: z.string().nullable().optional(),
  updateTime: PersistedDateSchema
});
export type UpdateAppMetadataWriteInput = z.input<typeof UpdateAppMetadataWriteSchema>;

/** 移动应用/文件夹写契约。 */
export const MoveAppWriteSchema = z.object({
  id: EntityIdStringSchema,
  parentId: EntityIdStringSchema.nullable(),
  ancestorIds: z.array(EntityIdStringSchema).optional(),
  inheritPermission: z.boolean().optional(),
  updateTime: PersistedDateSchema
});
export type MoveAppWriteInput = z.input<typeof MoveAppWriteSchema>;

/** 发布正式版本时更新应用状态与定时触发器写契约。 */
export const PublishAppStateWriteSchema = z.object({
  modelIssues: AppModelIssueWriteSchema.array().optional(),
  id: EntityIdStringSchema,
  updateTime: PersistedDateSchema,
  version: AppVersionWriteSchema,
  publishedVersionId: EntityIdStringSchema.optional(),
  scheduledTriggerConfig: ScheduledTriggerConfigWriteSchema.optional(),
  scheduledTriggerNextTime: PersistedDateSchema.optional(),
  clearScheduledTrigger: z.boolean().optional(),
  nodeVersionId: EntityIdStringSchema
});
export type PublishAppStateWriteInput = z.input<typeof PublishAppStateWriteSchema>;

/** App 领域仓储契约（DB 无关）。 */
export type AppRepository = {
  /** 只返回已标记的删除根节点，包含父节点已不存在的孤立记录。 */
  iterateDeletionRoots: () => AsyncGenerator<{ _id: string; teamId: string }>;
  /** 按主键读取应用完整元数据（含已软删除记录，1:1 匹配原 `MongoApp.findById`）。 */
  findById: (params: { id: string } & DbReadOptions) => Promise<AppDTO | null>;

  /** 按主键读取未软删除的应用完整元数据（可选校验 `teamId`）。 */
  findActiveById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<AppDTO | null>;

  /** 按主键与团队读取未软删除应用的发布并发元信息窄视图（`_id`/`name`/`avatar`/`type`/`publishedVersionId`）。 */
  findActivePublishedMetaById: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<AppPublishedMetaDTO | null>;

  /** 按主键与团队读取未软删除应用的发布指针与更新时间并发锁窄视图（`_id`/`publishedVersionId`/`updateTime`）。 */
  findActivePublishedLockById: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<AppPublishedLockDTO | null>;

  /** 按主键仅读取应用类型。 */
  findTypeById: (params: { id: string } & DbReadOptions) => Promise<AppTypeEnum | null>;

  /** 按主键仅读取应用名称。 */
  findNameById: (params: { id: string } & DbReadOptions) => Promise<string | null>;

  /** 按主键仅读取应用创建者 `tmbId`。 */
  findTmbIdById: (params: { id: string } & DbReadOptions) => Promise<string | null>;

  /** 按主键读取团队作用域（仅未软删除记录，供沙箱 source 校验）。 */
  findActiveTeamScopeById: (
    params: { id: string } & DbReadOptions
  ) => Promise<AppTeamScopeDTO | null>;

  /** 按主键判断应用是否已软删除（`deleteTime != null`）。 */
  existsDeletedById: (params: { id: string } & DbReadOptions) => Promise<boolean>;

  /** 判断指定应用是否归属于目标团队。 */
  existsByIdAndTeam: (params: { id: string; teamId: string } & DbReadOptions) => Promise<boolean>;

  /** 读取团队内置 `hidden` 应用主键。 */
  findHiddenIdByTeam: (params: { teamId: string } & DbReadOptions) => Promise<string | null>;

  /** 按主键读取当前正式发布指针（不限软删除态，供 `updateAppPublishedVersion` CAS 使用）。 */
  findPublishedPointerById: (
    params: { id: string } & DbReadOptions
  ) => Promise<AppPublishedPointerDTO | null>;

  /** 读取未软删除应用的当前正式发布指针字符串（限定团队与非空指针）。 */
  findActivePublishedVersionId: (
    params: { teamId: string; appId: string } & DbReadOptions
  ) => Promise<string | undefined>;

  /** 按主键读取精选/分享页所需的 4 字段展示摘要。 */
  findFavouriteSummaryById: (
    params: { id: string } & DbReadOptions
  ) => Promise<AppFavouriteSummaryDTO | null>;

  /** 按主键读取未软删除应用的 `parentId`。 */
  findActiveParentIdById: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<{ _id: string; parentId: string | null } | null>;

  /** 读取单个目录结构节点（可选限定 `teamId`、未软删除态与目录类型）。 */
  findFolderStructureNode: (
    params: {
      id: string;
      teamId?: string;
      activeOnly?: boolean;
      folderTypes?: readonly AppTypeEnum[];
    } & DbReadOptions
  ) => Promise<AppFolderStructureNodeDTO | null>;

  /** 按主键读取目录父级链接（`_id` 与 `parentId`，用于祖先路径计算）。 */
  findFolderParentLink: (
    params: {
      id: string;
      teamId: string;
      type?: AppTypeEnum;
      activeOnly?: boolean;
    } & DbReadOptions
  ) => Promise<AppParentLinkDTO | null>;

  /** 读取单个目录面包屑节点（`_id`/`name`/`parentId`）。 */
  findFolderPathNode: (
    params: { id: string; teamId: string; type: AppTypeEnum } & DbReadOptions
  ) => Promise<AppFolderPathNodeDTO | null>;

  /** 读取未软删除的单个目录作用域节点（`_id`/`parentId`/`type`/`ancestorIds`）。 */
  findActiveFolderScopeNodeById: (
    params: {
      id: string;
      teamId: string;
      types: readonly AppTypeEnum[];
    } & DbReadOptions
  ) => Promise<AppFolderScopeNodeDTO | null>;

  /** 按主键读取用于审计/评测展示的 5 字段宽容摘要（支持从库读取）。 */
  findAuditSummaryById: (
    params: { id: string } & DbReadOptions
  ) => Promise<AppAuditSummaryDTO | null>;

  /** 列出给定父节点集合下的所有直接子节点（用于权限树级联，采用 `strict` 逐行校验）。 */
  listDirectTreeChildren: (
    params: { teamId: string; parentIds: readonly string[] } & DbReadOptions
  ) => Promise<AppTreeNodeDTO[]>;

  /** 列出指定父节点下的所有子结构节点（用于移动深度校验，采用 `strict` 校验）。 */
  listFolderStructureChildren: (
    params: { teamId: string; parentId: string } & DbReadOptions
  ) => Promise<AppFolderStructureNodeDTO[]>;

  /** 分片批量读取指定父目录集合的直属子文件夹链接（用于重算后代 `ancestorIds`，采用 `strict` 校验）。 */
  listFolderLinksByParentIds: (
    params: { teamId: string; parentIds: readonly string[]; type: AppTypeEnum } & DbReadOptions
  ) => Promise<AppParentLinkDTO[]>;

  /** 读取团队内活跃目录作用域节点列表。 */
  listFolderScopeNodes: (
    params: {
      teamId: string;
      types: readonly AppTypeEnum[];
      ids?: readonly string[];
    } & DbReadOptions
  ) => Promise<AppFolderScopeNodeDTO[]>;

  /** 基于 `ancestorIds` 索引查询指定目录下全部后代目录 ID。 */
  listDescendantFolderIdsByAncestor: (
    params: { teamId: string; type: AppTypeEnum; ancestorId: string } & DbReadOptions
  ) => Promise<string[]>;

  /** 查询给定父目录下的直属未软删除目录 ID。 */
  listDirectChildFolderIds: (
    params: {
      teamId: string;
      type: AppTypeEnum;
      parentIds: readonly string[];
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 检查给定目录集合内是否存在至少一个可读的未软删除子应用。 */
  existsActiveInFoldersByIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      parentIds: readonly string[];
    } & DbReadOptions
  ) => Promise<boolean>;

  /** 按严格视图读取子树根节点。 */
  findSubtreeNodeById: <TView extends AppSubtreeNodeView>(
    params: { id: string; view: TView } & DbReadOptions
  ) => Promise<AppSubtreeNodeViewMap[TView] | null>;

  /** 按严格视图读取指定父节点的直接子应用（子树遍历专用，禁止静默丢行）。 */
  listSubtreeNodesByParent: <TView extends AppSubtreeNodeView>(
    params: { teamId: string; parentId: string; view: TView } & DbReadOptions
  ) => Promise<AppSubtreeNodeViewMap[TView][]>;

  /** 列出团队内所有应用的 `( _id, parentId )` 链接（用于团队删库找根，采用 `strict` 校验）。 */
  listParentLinksByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<AppParentLinkDTO[]>;

  /** 筛出团队内处于未软删除态且存在于目标集合的应用 ID（采用 `strict` 校验）。 */
  findActiveIdsByTeamAndIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 筛出团队内已标记软删除（`deleteTime != null`）的应用 ID（采用 `strict` 校验）。 */
  listDeletedIdsByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 筛出团队内类型为 `workflowTool` 的应用 ID（采用 `strict` 校验）。 */
  listWorkflowToolIdsByTeamAndIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 批量读取基础展示信息（`_id`/`name`/`avatar`，可选限定 `teamId`）。 */
  listBasicInfoByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<AppBasicInfoDTO[]>;

  /** 批量读取应用名称与软删除状态（用于 Sandbox 等审计展示）。 */
  listNameAndDeletedByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppNameAndDeletedDTO[]>;

  /** 批量读取用于审计日志补查的 5 字段摘要（支持从库读取与分片，容错避免误标已删）。 */
  listAuditSummariesByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<AppAuditSummaryDTO[]>;

  /** 列出团队内指定成员拥有的全部应用转移摘要（含软删除态，严格校验）。 */
  listTransferItemsByOwner: (
    params: { teamId: string; tmbId: string } & DbReadOptions
  ) => Promise<AppTransferItemDTO[]>;

  /** 按团队（及可选 ID/活跃态）列出应用所有者引用（`_id`/`tmbId`，严格校验）。 */
  listOwnerRefsByTeam: (
    params: { teamId: string; ids?: readonly string[]; activeOnly?: boolean } & DbReadOptions
  ) => Promise<AppOwnerRefDTO[]>;

  /** 按团队与 ID 列表读取完整应用记录（用于 MCP/HTTP 工具集读取）。 */
  listByTeamAndIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<AppDTO[]>;

  /** 按团队与 ID 列表读取指定字段子集（供工具集轻量查询复用）。 */
  listPartialByTeamAndIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      fields: readonly AppField[];
    } & DbReadOptions
  ) => Promise<AppPartialDTO[]>;

  /** 读取未迁移历史 MCP 工具集的旧子应用。 */
  listLegacyMcpChildApps: (
    params: { teamId: string; parentId: string } & DbReadOptions
  ) => Promise<AppLegacyMcpChildDTO[]>;

  /** 按 ID 与允许类型批量读取 MCP 工具列表展示摘要（仅 4 字段，隔离非严格字段与工作流大字段）。 */
  listMcpSummariesByIds: (
    params: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions
  ) => Promise<AppMcpSummaryDTO[]>;

  /** 按 ID 与允许类型批量读取完整 MCP 工具应用（用于工具定义与执行）。 */
  listMcpAppsByIds: (
    params: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions
  ) => Promise<AppDTO[]>;

  /** 列出团队内未软删除的工作流/MCP/HTTP 工具应用。 */
  listActiveWorkflowTools: (
    params: { teamId: string; types: readonly AppTypeEnum[] } & DbReadOptions
  ) => Promise<AppWorkflowToolSummaryDTO[]>;

  /** 列出团队精选应用所需的 4 字段摘要（支持按 `name` 模糊过滤）。 */
  listFavouriteSummariesByTeamAndIds: (
    params: { teamId: string; ids: readonly string[]; nameSearch?: string } & DbReadOptions
  ) => Promise<AppFavouriteSummaryDTO[]>;

  /** 系统管理员查询工作流工具列表（用于系统工具绑定）。 */
  listSystemWorkflowTools: (
    params: { searchKey?: string; limit: number } & DbReadOptions
  ) => Promise<AppBasicInfoDTO[]>;

  /** 列出符合列表条件且未软删除的树节点（供 `listV2` 合并目录视图计算可见子节点）。 */
  listTreeLinksForFilter: (
    params: { filter: AppListFilter } & DbReadOptions
  ) => Promise<AppFolderStructureNodeDTO[]>;

  /** 按 ID 列表批量读取未软删除应用列表项（不排序）。 */
  listListItemsByIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      includePinnedFields?: boolean;
    } & DbReadOptions
  ) => Promise<AppListItemDTO[]>;

  /** 查询应用列表（V1 语义：当 `limit` 为 `undefined` 时保持全量返回，支持 `pinnedFirst` 聚合排序）。 */
  findList: (
    params: {
      filter: AppListFilter;
      sort?: AppListSortEnum;
      pinnedFirst?: boolean;
      limit?: number;
      includePinnedFields?: boolean;
    } & DbReadOptions
  ) => Promise<AppListItemDTO[]>;

  /** 分页查询应用列表及总数（`pinnedFirst` 使用 `$facet` 同流读出，保持原子一致性）。 */
  findListPage: (
    params: {
      filter: AppListFilter;
      sort?: AppListSortEnum;
      pinnedFirst?: boolean;
      offset: number;
      limit: number;
      includePinnedFields?: boolean;
    } & DbReadOptions
  ) => Promise<{ list: AppListItemDTO[]; total: number }>;

  /** 管理后台分页检索应用列表（支持按团队 ID、应用 ID 与应用名过滤）。 */
  findAdminSearchPage: (
    params: {
      teamId?: string;
      appId?: string;
      appName?: string;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ list: AppAdminSearchItemDTO[]; total: number }>;

  /** 流式遍历团队已发布应用的版本指针（严格走覆盖索引范围扫描，提前退出自动关游标）。 */
  iterateTeamPublishedVersionIds: (
    params: { teamId: string } & DbReadOptions
  ) => AsyncGenerator<string>;

  /** 按稳定主键游标分页读取团队已发布应用与版本指针。 */
  findTeamPublishedAppPointerPage: (
    params: { teamId: string; afterAppId?: string; limit: number } & DbReadOptions
  ) => Promise<AppPublishedPointerDTO[]>;

  /** 列出团队内全部带发布指针的未软删除应用摘要（用于资源反查）。 */
  listPublishedAppsByTeam: (
    params: { teamId: string; ids?: readonly string[] } & DbReadOptions
  ) => Promise<AppPublishedLookupSummaryDTO[]>;

  /** 按更新时间和 ID 排序读取有问题的应用候选。 */
  listModelIssueCandidates: (
    params: { teamId: string; category: 'agent' | 'tool' } & DbReadOptions
  ) => Promise<AppModelIssueCandidateDTO[]>;

  /** 按稳定的 ID 游标读取当前发布版本。恢复扫描可以只查已有的模型问题。 */
  findModelIssueScanPage: (params: {
    teamId?: string;
    afterAppId?: string;
    existingModelIds?: readonly string[];
    limit: number;
  }) => Promise<AppModelIssueScanRow[]>;

  /** CAS 冲突后重读仍指向同一发布版本的应用。 */
  findModelIssueScanRow: (
    current: Pick<AppModelIssueScanRow, '_id' | 'teamId' | 'publishedVersionId'>
  ) => Promise<AppModelIssueScanRow | null>;

  /** 按发布指针和可选更新时间校验，原子替换本批扫描负责的问题。 */
  updateModelIssuesIfCurrent: (
    params: {
      expected: AppModelIssueScanRow;
      patch: {
        handledModelIds: readonly string[];
        issues: readonly AppModelIssue[];
        existingOnly?: boolean;
      };
      matchUpdateTime?: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 扫描当前到期需要执行的定时触发应用列表（保留原始非法配置以便调度器清理）。 */
  listDueScheduledTriggers: (
    params: { now: Date } & DbReadOptions
  ) => Promise<AppScheduledTriggerDueDTO[]>;

  /** 统计应用数量（不自动过滤 `deleteTime`，1:1 保持旧计数口径）。 */
  count: (params: AppCountFilter & DbReadOptions) => Promise<number>;

  /** 创建应用或文件夹并返回归一化 DTO。 */
  create: (params: { data: CreateAppWriteInput } & DbWriteOptions) => Promise<AppDTO>;

  /** 创建初始版本后回写 `publishedVersionId` 与 `pluginData.nodeVersion`。 */
  updatePublishedVersionAndNodeVersion: (
    params: { id: string; versionId: string; modelIssues?: AppModelIssue[] } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新应用类型（用于应用类型转换为 workflow）。 */
  updateTypeById: (
    params: { id: string; type: AppTypeEnum; updateTime?: Date } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新未软删除应用的基础元数据，并返回更新前的旧头像路径。 */
  updateMetadataAndReturnPreviousAvatar: (
    params: { id: string; data: UpdateAppMetadataWriteInput } & DbWriteOptions
  ) => Promise<{ previousAvatar?: string } | null>;

  /** 同步更新指定父工具集下所有子应用的头像。 */
  updateAvatarByParent: (
    params: { teamId: string; parentId: string; avatar: string } & DbWriteOptions
  ) => Promise<number>;

  /** 移动应用/文件夹：更新 `parentId`、`updateTime` 以及可选的 `ancestorIds` 与 `inheritPermission`。 */
  moveById: (params: MoveAppWriteInput & DbWriteOptions) => Promise<boolean>;

  /** 批量重写后代文件夹的 `ancestorIds` 路径数组。 */
  bulkUpdateFolderAncestorIds: (
    params: {
      teamId: string;
      type: AppTypeEnum;
      updates: readonly { id: string; ancestorIds: readonly string[] }[];
    } & DbWriteOptions
  ) => Promise<void>;

  /** 设置应用的 `inheritPermission` 继承开关。 */
  setInheritPermission: (
    params: { id: string; teamId?: string; inheritPermission: boolean } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新 `updateTime` 并返回 `{ _id, parentId }`，供父文件夹时间戳级联刷新与草稿保存使用。 */
  touchUpdateTimeById: (
    params: { id: string; updateTime?: Date } & DbWriteOptions
  ) => Promise<{ _id: string; parentId: string | null } | null>;

  /** 发布版本时更新应用版本、发布指针、节点版本及定时触发器配置（精确匹配时返回 `true`）。 */
  updatePublishedVersionOnPublish: (
    params: PublishAppStateWriteInput & DbWriteOptions
  ) => Promise<boolean>;

  /** CAS 切换团队内未软删除应用的 `publishedVersionId` 与 `pluginData.nodeVersion`。 */
  casUpdatePublishedVersionPointer: (
    params: {
      teamId: string;
      appId: string;
      expectedVersionId: string;
      newVersionId: string;
      updateTime: Date;
      modelIssues?: AppModelIssue[];
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** CAS 刷新已发布版本下应用的 `updateTime`（供资源就地清理并发锁使用）。 */
  casTouchUpdateTimeForPublishedVersion: (
    params: {
      teamId: string;
      appId: string;
      expectedVersionId: string;
      nextUpdateTime: Date;
      modelIssues?: AppModelIssue[];
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** CAS 更新工具集当前正式版本时的 `updateTime` 与可选缺失指针修复。 */
  repairOrTouchPublishedVersion: (
    params: {
      appId: string;
      expectedPublishedVersionId?: string;
      repairPublishedVersionId?: string;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** CAS 回写或摘除定时触发器的下一次触发时间。 */
  updateScheduledTriggerNextTime: (
    params: {
      appId: string;
      expectedPublishedVersionId?: string;
      expectedNextTime?: Date;
      nextTime: Date | null;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 更新置顶状态（置顶时幂等保留首次 `pinnedAt`，取消置顶时清除 `pinnedAt`）。 */
  updatePin: (
    params: {
      teamId: string;
      appId: string;
      isPinned: boolean;
      pinnedAt?: Date;
    } & DbWriteOptions
  ) => Promise<void>;

  /** 批量设置或清除应用的精选标记 `favourite`。 */
  setFavouriteFlagByIds: (
    params: {
      teamId: string;
      appIds: readonly string[];
      favourite: true | null;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 批量同步首页快捷应用的 `quick` 标记。 */
  syncQuickFlags: (
    params: {
      teamId: string;
      removeIds: readonly string[];
      addIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<void>;

  /** 转移单个应用所有权并关闭继承权限（带旧所有者 CAS 校验）。 */
  transferOwnerAndBreakInheritById: (
    params: {
      id: string;
      teamId: string;
      fromTmbId: string;
      toTmbId: string;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 批量将团队内归属 `fromTmbId` 的应用（可选限定 `appIds`）转移给 `toTmbId`。 */
  transferOwnerByIds: (
    params: {
      teamId: string;
      fromTmbId: string;
      toTmbId: string;
      appIds?: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 软删除标记应用（设置 `deleteTime`；不传 `appIds` 时标记团队内全部应用）。 */
  markDeleted: (
    params: {
      teamId: string;
      appIds?: readonly string[];
      deleteTime: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按主键硬删单条应用记录。 */
  deleteById: (params: { id: string } & DbWriteOptions) => Promise<boolean>;
};
