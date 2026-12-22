import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { BoolSchema, optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  DatasetModelIssueSchema,
  DatasetModelSlotWriteSchema,
  ModelIssueStatusWriteSchema
} from '@fastgpt/global/core/ai/model/issue';
import {
  APIFileServerSchema,
  ApiDatasetServerPatchSchema,
  DingtalkServerSchema,
  FeishuServerSchema,
  YuqueServerSchema
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetTypeEnum,
  ParagraphChunkAIModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetCollectionTrainingPausedStatusSchema,
  DatasetSchema,
  ChunkSettingsSchema,
  sangforFileParseConfigSchema,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import {
  DatasetVectorIndexStateOptionalReadSchema,
  DatasetVectorIndexStateSchema,
  type DatasetVectorData
} from '@fastgpt/global/core/dataset/vectorData/type';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 知识库类型严格枚举（决定目录树、权限继承与同步分发路径，不可静默降级）。 */
const DatasetTypeWriteSchema = strictEnum(DatasetTypeEnum, {
  reason: '知识库类型决定目录树结构、权限继承与同步分发分支，不可静默降级'
});

/** 向量索引提供商名称严格枚举（写路径定位字段，不可静默降级）。 */
export const DatasetVectorIndexFieldSchema = strictEnum(['pgIndex', 'openGaussIndex'] as const, {
  reason: '向量局部索引状态字段决定写回列，不可静默降级'
});
export type DatasetVectorIndexField = z.infer<typeof DatasetVectorIndexFieldSchema>;

/** 向量索引生命周期状态严格枚举（写路径状态机，不可静默降级）。 */
export const DatasetVectorIndexStateWriteSchema = strictEnum(DatasetVectorIndexStateSchema.enum, {
  reason: '向量局部索引状态机流转决定建图并发门禁，不可静默降级'
});
export type DatasetVectorIndexState = NonNullable<DatasetVectorData['pgIndex']>;

/**
 * 清理存量普通对象中的 `null`/`undefined` 属性（非普通对象归约为 `undefined`，干净对象零浅拷贝）：
 * 用于在不复制共享 Schema 字段定义的前提下，让读边界仅执行单次共享 Schema 解析并兼容旧 `null` 可选子字段。
 */
const stripNullishObjectEntries = (value: unknown): unknown => {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  let stripped: Record<string, unknown> | undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined) {
      if (!stripped) {
        stripped = {};
        for (const [prevKey, prevEntry] of Object.entries(value)) {
          if (prevKey === key) break;
          stripped[prevKey] = prevEntry;
        }
      }
    } else if (stripped) {
      stripped[key] = entry;
    }
  }
  return stripped ?? value;
};

/**
 * 兼容旧版无类型 Mongoose `Object` 存量文档中的半截/空对象子配置（单次解析）：
 * - `null`/`undefined`/非对象直接归约为 `undefined`；
 * - 剔除存量 `null` 可选子字段后交由现行共享 Schema 单次校验（继承全部必填字段与归一化规则）；
 * - 缺失必填字段或类型损坏的历史子对象降级为 `undefined`，避免阻断整条知识库读取。
 */
const tolerantLegacyObjectField = <TSchema extends z.ZodTypeAny>(schema: TSchema) =>
  z.preprocess(stripNullishObjectEntries, schema.optional()).catch(undefined);

/** 网站知识库配置读模型。 */
const DatasetWebsiteConfigReadSchema = z.object({
  url: z.string(),
  selector: nullishToDefault(z.string(), 'body')
});

/**
 * 知识库外部来源配置读模型（宽出严进）：
 * - 直接从 `ApiDatasetServerPatchSchema` 与四个现行 Provider Schema 派生，保持单一契约来源与单次解析；
 * - 顶层非对象脏值（如字符串/数组）仍触发 Fail-Fast `DbRecordCorruptedError`；
 * - 对象形态下兼容旧无类型 `Object` 存量文档中的 `null` 子字段、遗留半截子配置对象，以及目录上的脏 `permissionSync` 字段以便清除。
 */
const DatasetApiDatasetServerReadSchema = ApiDatasetServerPatchSchema.extend({
  apiServer: tolerantLegacyObjectField(APIFileServerSchema),
  feishuServer: tolerantLegacyObjectField(FeishuServerSchema),
  yuqueServer: tolerantLegacyObjectField(YuqueServerSchema),
  dingtalkServer: tolerantLegacyObjectField(DingtalkServerSchema),
  permissionSync: optionalNullToUndefined(BoolSchema)
}).transform((value) => omitUndefinedFields(value));

/**
 * 跨树权限同步与离职交接锁库专用的外部托管标志窄读契约：
 * 仅提取 `permissionSync` 布尔标志，隔离目录或存量脏记录上无关的非对象 `apiDatasetServer` 与子配置，
 * 避免祖先 ACL 修改或成员交接在业务剪枝前因无关字段异常整体回滚。
 */
const DatasetPermissionSyncFlagServerReadSchema = z
  .unknown()
  .optional()
  .transform((value): { permissionSync: boolean } | undefined => {
    if (!isPlainRecord(value)) {
      return undefined;
    }
    const parsed = BoolSchema.safeParse(value.permissionSync);
    return parsed.success ? { permissionSync: parsed.data } : undefined;
  });

/** 展示用字符串容错归一化（历史缺失或非字符串降级为 `undefined`，避免阻断审计补查或离职交接）。 */
const optionalAuditDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

/** 分块配置读模型（兼容历史缺省/未知枚举与空值，不因旧脏值阻断读取）。 */
const DatasetChunkSettingsReadSchema = z.object({
  trainingType: optionalFallbackEnum(DatasetCollectionDataProcessModeEnum),
  chunkTriggerType: optionalFallbackEnum(ChunkTriggerConfigTypeEnum),
  chunkTriggerMinSize: optionalNullToUndefined(z.number()),
  dataEnhanceCollectionName: optionalNullToUndefined(z.boolean()),
  imageIndex: optionalNullToUndefined(z.boolean()),
  autoIndexes: optionalNullToUndefined(z.boolean()),
  indexPrefixTitle: optionalNullToUndefined(z.boolean()),
  chunkSettingMode: optionalFallbackEnum(ChunkSettingModeEnum),
  chunkSplitMode: optionalFallbackEnum(DataChunkSplitModeEnum),
  paragraphChunkAIMode: optionalFallbackEnum(ParagraphChunkAIModeEnum),
  paragraphChunkDeep: optionalNullToUndefined(z.number()),
  paragraphChunkMinSize: optionalNullToUndefined(z.number()),
  chunkSize: optionalNullToUndefined(z.number()),
  chunkSplitter: optionalNullToUndefined(z.string()),
  indexSize: optionalNullToUndefined(z.number()),
  qaPrompt: optionalNullToUndefined(z.string())
});

/** 外部文档解析配置读模型。 */
const DatasetSangforFileParseConfigReadSchema = z.object({
  keep_header_footer: optionalNullToUndefined(z.boolean()),
  keep_appendix: optionalNullToUndefined(z.boolean()),
  image_analysis: optionalNullToUndefined(z.boolean()),
  chart_analysis: optionalNullToUndefined(z.boolean())
});

/** 向量局部索引生命周期元数据读模型（未知状态降级为 undefined）。 */
export const DatasetVectorDataReadSchema = z.object({
  pgIndex: DatasetVectorIndexStateOptionalReadSchema,
  pgIndexCheckedAt: optionalNullToUndefined(PersistedDateSchema),
  openGaussIndex: DatasetVectorIndexStateOptionalReadSchema,
  openGaussIndexCheckedAt: optionalNullToUndefined(PersistedDateSchema)
});
export type DatasetVectorDataDTO = z.infer<typeof DatasetVectorDataReadSchema>;

/**
 * 知识库领域读模型契约：
 * - 统一将实体 ID 归一为小写 24-hex 字符串；
 * - 保留 `avatar` 与 `createTime` 的可选/缺省原语义，不捏造默认头像或伪造创建时间（由列表接口按 `_id` 时间戳回退）；
 * - `apiDatasetServer` 复用 `ApiDatasetServerPatchSchema` 归一化 `apiServer.baseUrl` 协议并容忍历史目录上的脏 `permissionSync` 字段以便清除；
 * - 历史异构模型 ID 在仓储底层已归一为字符串，出口严格为 `string | undefined`。
 */
export const DatasetReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: EntityIdSchema.nullish().transform((value): string | null => value ?? null),
  ancestorIds: optionalNullToUndefined(z.array(EntityIdSchema)),
  userId: optionalNullToUndefined(EntityIdSchema),
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  type: DatasetTypeWriteSchema,
  avatar: optionalNullToUndefined(z.string()),
  name: z.string(),
  intro: nullishToDefault(z.string(), ''),
  createTime: optionalNullToUndefined(PersistedDateSchema),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  vectorModel: optionalNullToUndefined(z.string()),
  vectorModelId: optionalNullToUndefined(z.string()),
  agentModel: optionalNullToUndefined(z.string()),
  agentModelId: optionalNullToUndefined(z.string()),
  vlmModel: optionalNullToUndefined(z.string()),
  vlmModelId: optionalNullToUndefined(z.string()),
  websiteConfig: tolerantLegacyObjectField(DatasetWebsiteConfigReadSchema),
  websiteRebuildPending: optionalNullToUndefined(z.boolean()),
  chunkSettings: optionalNullToUndefined(DatasetChunkSettingsReadSchema),
  sangforFileParseConfig: optionalNullToUndefined(DatasetSangforFileParseConfigReadSchema),
  inheritPermission: nullishToDefault(z.boolean(), true),
  collectionPermissionTask: DatasetSchema.shape.collectionPermissionTask,
  collectionPermissionEnabled: optionalNullToUndefined(z.boolean()),
  vectorData: optionalNullToUndefined(DatasetVectorDataReadSchema),
  apiDatasetServer: optionalNullToUndefined(DatasetApiDatasetServerReadSchema),
  deleteTime: PersistedDateSchema.nullish(),
  autoSync: optionalNullToUndefined(z.boolean()),
  syncAll: optionalNullToUndefined(z.boolean()),
  externalReadUrl: optionalNullToUndefined(z.string()),
  defaultPermission: optionalNullToUndefined(z.number()),
  apiServer: tolerantLegacyObjectField(APIFileServerSchema),
  feishuServer: tolerantLegacyObjectField(FeishuServerSchema),
  yuqueServer: tolerantLegacyObjectField(YuqueServerSchema),
  dingtalkServer: tolerantLegacyObjectField(DingtalkServerSchema)
});
export type DatasetDTO = z.infer<typeof DatasetReadSchema>;

const DatasetModelIssueWriteSchema = DatasetModelIssueSchema.extend({
  status: ModelIssueStatusWriteSchema,
  slot: DatasetModelSlotWriteSchema
});
export type DatasetModelIssueWriteInput = z.input<typeof DatasetModelIssueWriteSchema>;
export const DatasetModelIssueListWriteSchema = DatasetModelIssueWriteSchema.array();

export const DatasetModelIssueCandidateReadSchema = DatasetReadSchema.pick({
  _id: true,
  tmbId: true,
  name: true,
  avatar: true,
  type: true,
  parentId: true,
  inheritPermission: true,
  apiDatasetServer: true,
  updateTime: true
}).extend({
  modelIssues: optionalNullToUndefined(DatasetModelIssueSchema.array())
});
export type DatasetModelIssueCandidateDTO = z.infer<typeof DatasetModelIssueCandidateReadSchema>;

/** 写权限同步加锁后返回的知识库配置窄 Read Schema。 */
export const DatasetPermissionLockReadSchema = DatasetReadSchema.pick({
  collectionPermissionTask: true,
  apiDatasetServer: true
});
/** 写权限同步加锁后返回的知识库配置窄 DTO。 */
export type DatasetPermissionLockDTO = z.infer<typeof DatasetPermissionLockReadSchema>;

/** 权限同步抓取前读取的知识库上下文窄 Read Schema（与锁后复核复用同一 apiDatasetServer 归一化契约）。 */
export const DatasetPermissionSyncContextReadSchema = DatasetReadSchema.pick({
  tmbId: true,
  collectionPermissionEnabled: true,
  apiDatasetServer: true
});
/** 权限同步抓取前读取的知识库上下文窄 DTO。 */
export type DatasetPermissionSyncContextDTO = z.infer<
  typeof DatasetPermissionSyncContextReadSchema
>;

/** 知识库检索目标窄 Read Schema（覆盖快照鉴权与模型解析所需字段）。 */
export const DatasetSearchTargetReadSchema = DatasetReadSchema.pick({
  _id: true,
  teamId: true,
  name: true,
  type: true,
  vectorModelId: true,
  vectorModel: true,
  vlmModelId: true,
  vlmModel: true
});
/** 知识库检索目标窄 DTO。 */
export type DatasetSearchTargetDTO = z.infer<typeof DatasetSearchTargetReadSchema>;

/** 仅含主键的窄 Read Schema（隔离历史脏字段）。 */
export const DatasetIdReadSchema = DatasetReadSchema.pick({
  _id: true
});
export const DatasetSyncScheduleReadSchema = DatasetIdReadSchema.extend({
  nextSyncAt: PersistedDateSchema.nullish()
});
export type DatasetSyncSchedule = z.infer<typeof DatasetSyncScheduleReadSchema>;

export type DatasetIdDTO = z.infer<typeof DatasetIdReadSchema>;

/** 仅含主键与父级引用的窄 Read Schema（供团队删库找根节点使用，隔离无关脏字段）。 */
export const DatasetIdParentReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true
});
export type DatasetIdParentDTO = z.infer<typeof DatasetIdParentReadSchema>;

/** 知识库名称窄 Read Schema（供路径/日志/运维回查名称）。 */
export const DatasetNameReadSchema = DatasetReadSchema.pick({
  _id: true,
  name: true
});
export type DatasetNameDTO = z.infer<typeof DatasetNameReadSchema>;

/** 知识库摘要窄 Read Schema（供 Agent 运行时上下文注入）。 */
export const DatasetSummaryReadSchema = DatasetReadSchema.pick({
  _id: true,
  name: true,
  intro: true
});
export type DatasetSummaryDTO = z.infer<typeof DatasetSummaryReadSchema>;

/** 应用详情引用的知识库实时元数据窄 Read Schema。 */
export const DatasetDetailRefReadSchema = DatasetReadSchema.pick({
  _id: true,
  avatar: true,
  name: true,
  vectorModelId: true,
  vectorModel: true
});
export type DatasetDetailRefDTO = z.infer<typeof DatasetDetailRefReadSchema>;

/** 辅助生成可选知识库卡片窄 Read Schema。 */
export const DatasetAccessibleCardReadSchema = DatasetReadSchema.pick({
  _id: true,
  name: true,
  intro: true,
  avatar: true,
  vectorModelId: true,
  vectorModel: true
});
export type DatasetAccessibleCardDTO = z.infer<typeof DatasetAccessibleCardReadSchema>;

/** 知识库列表项窄 Read Schema（覆盖 list / listV2 所需字段）。 */
export const DatasetListItemReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true,
  teamId: true,
  tmbId: true,
  avatar: true,
  name: true,
  intro: true,
  type: true,
  vectorModelId: true,
  agentModelId: true,
  vlmModelId: true,
  vectorModel: true,
  agentModel: true,
  vlmModel: true,
  inheritPermission: true,
  createTime: true,
  updateTime: true,
  apiDatasetServer: true
});
export type DatasetListItemDTO = z.infer<typeof DatasetListItemReadSchema>;

/** 运维管理后台知识库分页列表窄 Read Schema。 */
export const DatasetAdminListItemReadSchema = DatasetReadSchema.pick({
  _id: true,
  name: true,
  intro: true,
  teamId: true,
  tmbId: true
});
export type DatasetAdminListItemDTO = z.infer<typeof DatasetAdminListItemReadSchema>;

/** 资源树权限同步窄 Read Schema（仅投影 `_id`/`parentId`/`inheritPermission`）。 */
export const DatasetTreeNodeReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true,
  inheritPermission: true
});
export type DatasetTreeNodeDTO = z.infer<typeof DatasetTreeNodeReadSchema>;

/** 目录层级校验与可见性窄 Read Schema。 */
export const DatasetParentLinkReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true,
  type: true
});
export type DatasetParentLinkDTO = z.infer<typeof DatasetParentLinkReadSchema>;

/** 导航路径单节点窄 Read Schema（仅投影 `_id`/`parentId`/`name`，不读取 `ancestorIds`）。 */
export const DatasetFolderPathNodeReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true,
  name: true
});
export type DatasetFolderPathNodeDTO = z.infer<typeof DatasetFolderPathNodeReadSchema>;

/** 目录树层级窄 Read Schema（仅投影 `_id`/`parentId`/`type`/`ancestorIds`，隔离缺失 `name` 的旧脏行）。 */
export const DatasetFolderHierarchyNodeReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true,
  type: true,
  ancestorIds: true
});
export type DatasetFolderHierarchyNodeDTO = z.infer<typeof DatasetFolderHierarchyNodeReadSchema>;

/** 引用查询子树遍历最小窄 Read Schema（仅投影 `_id`/`deleteTime`，隔离无关历史脏字段）。 */
export const DatasetDeleteStateReadSchema = DatasetReadSchema.pick({
  _id: true,
  deleteTime: true
});
export type DatasetDeleteStateDTO = z.infer<typeof DatasetDeleteStateReadSchema>;

/** 物理删库子树清理窄 Read Schema（仅投影 `_id`/`teamId`/`avatar`，隔离 `deleteTime` 等非清理字段）。 */
export const DatasetDeleteNodeReadSchema = DatasetReadSchema.pick({
  _id: true,
  teamId: true,
  avatar: true
});
export type DatasetDeleteNodeDTO = z.infer<typeof DatasetDeleteNodeReadSchema>;

/** 子树遍历最小窄视图映射（按调用方实际消费字段收口，避免无关历史脏字段导致漏标或漏删分支）。 */
export type DatasetSubtreeNodeViewMap = {
  id: DatasetIdDTO;
  deleteState: DatasetDeleteStateDTO;
  deleteCleanup: DatasetDeleteNodeDTO;
};
export type DatasetSubtreeNodeView = keyof DatasetSubtreeNodeViewMap;

/** 成员离职知识库交接窄 Read Schema（资源身份/类型/删除态严格校验，通知展示名兼容历史缺失或非字符串）。 */
export const DatasetTransferItemReadSchema = DatasetReadSchema.pick({
  _id: true,
  type: true,
  deleteTime: true
}).extend({
  name: optionalAuditDisplayStringSchema.transform((value): string => value ?? '')
});
export type DatasetTransferItemDTO = z.infer<typeof DatasetTransferItemReadSchema>;

/** Collection 权限开关最小窄 Read Schema（仅投影开关与切换方向，隔离无关脏字段）。 */
export const DatasetCollectionPermissionFlagReadSchema = DatasetReadSchema.pick({
  collectionPermissionTask: true,
  _id: true,
  collectionPermissionEnabled: true
});
export type DatasetCollectionPermissionFlagDTO = z.infer<
  typeof DatasetCollectionPermissionFlagReadSchema
>;

/** 仅读取外部来源配置的窄 Read Schema（仅投影 `_id`/`apiDatasetServer`）。 */
export const DatasetApiServerReadSchema = DatasetReadSchema.pick({
  collectionPermissionTask: true,
  _id: true,
  apiDatasetServer: true
});
export type DatasetApiServerDTO = z.infer<typeof DatasetApiServerReadSchema>;

/** 权限同步作业目标窄 Read Schema（仅投影 `_id`/`teamId`/`apiDatasetServer`）。 */
export const DatasetPermissionSyncTargetReadSchema = DatasetReadSchema.pick({
  _id: true,
  teamId: true,
  apiDatasetServer: true
});
export type DatasetPermissionSyncTargetDTO = z.infer<typeof DatasetPermissionSyncTargetReadSchema>;

/** 成员离职交接与锁库所需的集合权限元信息窄 Read Schema（仅消费托管标志，隔离无关外部配置脏字段）。 */
export const DatasetCollectionPermissionMetaReadSchema = DatasetReadSchema.pick({
  collectionPermissionTask: true,
  _id: true,
  collectionPermissionEnabled: true
}).extend({
  apiDatasetServer: DatasetPermissionSyncFlagServerReadSchema
});
export type DatasetCollectionPermissionMetaDTO = z.infer<
  typeof DatasetCollectionPermissionMetaReadSchema
>;

/** 跨树同步根节点判定所需的类型与托管标志窄 Read Schema（仅消费托管标志，隔离目录上无关外部配置脏字段）。 */
export const DatasetTypeApiServerReadSchema = DatasetReadSchema.pick({
  _id: true,
  type: true
}).extend({
  apiDatasetServer: DatasetPermissionSyncFlagServerReadSchema
});
export type DatasetTypeApiServerDTO = z.infer<typeof DatasetTypeApiServerReadSchema>;

/** 配置更新事务锁后决策所需的权限、模型及分块配置。 */
export const DatasetPermissionUpdateLockReadSchema = DatasetReadSchema.pick({
  collectionPermissionTask: true,
  chunkSettings: true,
  _id: true,
  type: true,
  agentModelId: true,
  vlmModelId: true,
  vectorModelId: true,
  collectionPermissionEnabled: true,
  apiDatasetServer: true
});
export type DatasetPermissionUpdateLockDTO = z.infer<typeof DatasetPermissionUpdateLockReadSchema>;

/** 跨树权限同步按层展开子节点专用的窄 Read Schema（仅消费托管标志，避免目录残留非对象 `apiDatasetServer` 阻断 ACL 级联）。 */
export const DatasetCollectionPermissionStateReadSchema = DatasetReadSchema.pick({
  _id: true,
  parentId: true,
  type: true,
  inheritPermission: true
}).extend({
  apiDatasetServer: DatasetPermissionSyncFlagServerReadSchema
});
export type DatasetCollectionPermissionStateDTO = z.infer<
  typeof DatasetCollectionPermissionStateReadSchema
>;

/** API 知识库同步范围锁后窄 Read Schema。 */
export const DatasetSyncScopeReadSchema = DatasetReadSchema.pick({
  _id: true,
  syncAll: true
});
export type DatasetSyncScopeDTO = z.infer<typeof DatasetSyncScopeReadSchema>;

/** 向量索引模型引用窄 Read Schema。 */
export const DatasetIndexModelRefReadSchema = DatasetReadSchema.pick({
  _id: true,
  vectorModelId: true,
  vectorModel: true
});
export type DatasetIndexModelRefDTO = z.infer<typeof DatasetIndexModelRefReadSchema>;

/** 切换向量模型窄 Read Schema。 */
export const DatasetEmbeddingSwitchReadSchema = DatasetReadSchema.pick({
  _id: true,
  name: true,
  avatar: true,
  type: true,
  agentModelId: true,
  vectorModelId: true,
  vectorModel: true,
  vlmModelId: true,
  vlmModel: true
});
export type DatasetEmbeddingSwitchDTO = z.infer<typeof DatasetEmbeddingSwitchReadSchema>;

/** 向量局部索引元数据行窄 Read Schema。 */
export const DatasetVectorDataRowReadSchema = DatasetReadSchema.pick({
  _id: true,
  vectorData: true
});
export type DatasetVectorDataRowDTO = z.infer<typeof DatasetVectorDataRowReadSchema>;

const auditDisplayDeleteTimeSchema = z
  .unknown()
  .optional()
  .transform((value): Date | null | undefined => {
    if (value === undefined || value === null) {
      return value;
    }
    const parsed = PersistedDateSchema.safeParse(value);
    if (parsed.success) {
      return parsed.data;
    }
    // 兼容历史非 Date 脏值：按旧 .lean() 真值语义保留删除状态，绝不因单字段损坏丢弃整行而误标 deleted: true。
    return value ? new Date(0) : null;
  });

/**
 * 审计日志资源补查容错 Read Schema：
 * 始终保留命中记录的身份（`_id`）与删除状态（`deleteTime`），对 `name`/`avatar`/`type` 等展示字段独立归一或降级，
 * 绝不因历史脏记录（如非标准类型、非字符串展示字段）丢弃整行而使 Pro 补查误标 `deleted: true` / `datasetDeleted: true`。
 */
export const DatasetAuditDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  avatar: optionalAuditDisplayStringSchema,
  type: optionalAuditDisplayStringSchema,
  deleteTime: auditDisplayDeleteTimeSchema
});
export type DatasetAuditDisplayDTO = z.infer<typeof DatasetAuditDisplayReadSchema>;

/**
 * 模型引用字段的数据库无关 CAS 预期态，用于在不泄露底层驱动类型的前提下精确匹配历史异构存储值
 * （缺失字段 / 显式 null / 原样大小写字符串 / 实体 ID 原始二进制类型）。
 */
export type DatasetModelSlotExpectedState =
  | { kind: 'missing' }
  | { kind: 'null' }
  | { kind: 'string'; value: string }
  | { kind: 'entityId'; value: string };

/** 流式扫描知识库模型引用的窄行 DTO（含每个模型槽位的精确 CAS 预期态）。 */
export type DatasetModelReferenceSlotRowDTO = {
  _id: string;
  vectorModelId?: string;
  agentModelId?: string;
  vlmModelId?: string;
  vectorModelIdCas: DatasetModelSlotExpectedState;
  agentModelIdCas: DatasetModelSlotExpectedState;
  vlmModelIdCas: DatasetModelSlotExpectedState;
};

/** 模型批量替换流式扫描与重试重读行 DTO。 */
export type DatasetModelReplacementRowDTO = DatasetModelReferenceSlotRowDTO & {
  name?: string;
  avatar?: string;
  type?: DatasetTypeEnum;
};

export type DatasetModelIssueScanRowDTO = DatasetModelReferenceSlotRowDTO & {
  teamId: string;
  modelIssues?: z.infer<typeof DatasetModelIssueSchema>[];
};

/** 知识库列表权限范围条件（DB 无关）。 */
export type DatasetAccessScope =
  | { kind: 'all' }
  | { kind: 'ids'; datasetIds: readonly string[] }
  | {
      kind: 'teamOwnerWithoutApiDataset';
      ownerTmbId: string;
      datasetIds: readonly string[];
    };

/** 知识库列表目录/ID 范围条件（DB 无关）。 */
export type DatasetListParentScope =
  | { kind: 'any' }
  | { kind: 'exact'; parentId: string | null }
  | { kind: 'inFolders'; folderIds: readonly string[]; includeRoot?: boolean }
  | { kind: 'ids'; datasetIds: readonly string[] };

/** 知识库列表排序方式。 */
export type DatasetListSort = 'updateTimeDesc' | 'createTimeAsc' | 'createTimeDesc';

/** 网站知识库配置写模型。 */
const DatasetWebsiteConfigWriteSchema = z.object({
  url: z.string(),
  selector: z.string().optional()
});

/**
 * 创建知识库严进写模型（不严于已发布 API 契约；仅显式传入 `ancestorIds` 时才持久化，
 * 避免非文件夹文档落入 `ancestorIds` 部分索引）。
 */
export const CreateDatasetWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  parentId: EntityIdStringSchema.nullable().optional(),
  ancestorIds: z.array(EntityIdStringSchema).optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  type: DatasetTypeWriteSchema.optional(),
  name: z.string(),
  avatar: z.string().optional(),
  intro: z.string().optional(),
  vectorModelId: z.string().optional(),
  agentModelId: z.string().optional(),
  vlmModelId: z.string().optional(),
  modelIssues: DatasetModelIssueListWriteSchema.optional(),
  vectorModel: z.string().optional(),
  agentModel: z.string().optional(),
  vlmModel: z.string().optional(),
  websiteConfig: DatasetWebsiteConfigWriteSchema.optional(),
  chunkSettings: ChunkSettingsSchema.optional(),
  sangforFileParseConfig: sangforFileParseConfigSchema.optional(),
  apiDatasetServer: ApiDatasetServerPatchSchema.optional(),
  inheritPermission: z.boolean().optional(),
  collectionPermissionEnabled: z.boolean().optional(),
  autoSync: z.boolean().optional(),
  syncAll: z.boolean().optional(),
  externalReadUrl: z.string().optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional(),
  deleteTime: PersistedDateSchema.nullable().optional()
});
export type CreateDatasetWriteInput = z.input<typeof CreateDatasetWriteSchema>;

/**
 * 局部更新知识库配置严进写模型：
 * - 仅写入显式传入的字段，绝不将读默认值整块覆写；
 * - `apiDatasetServerPatch` 按叶路径局部合并，保留未提交的敏感凭据兄弟字段；
 * - `clearVlmModel` 为 true 时同时清除 `vlmModelId` 与历史 `vlmModel`。
 */
export const UpdateDatasetConfigWriteSchema = z.object({
  name: z.string().optional(),
  avatar: z.string().optional(),
  intro: z.string().optional(),
  agentModelId: z.string().optional(),
  vlmModelId: z.string().optional(),
  clearVlmModel: z.boolean().optional(),
  modelIssues: DatasetModelIssueListWriteSchema.optional(),
  websiteConfig: DatasetWebsiteConfigWriteSchema.optional(),
  chunkSettings: ChunkSettingsSchema.optional(),
  websiteRebuildPending: z.literal(true).optional(),
  externalReadUrl: z.string().optional(),
  autoSync: z.boolean().optional(),
  syncAll: z.boolean().optional(),
  sangforFileParseConfig: sangforFileParseConfigSchema.optional(),
  apiDatasetServerPatch: ApiDatasetServerPatchSchema.optional(),
  updateTime: PersistedDateSchema.optional()
});
export type UpdateDatasetConfigWriteInput = z.input<typeof UpdateDatasetConfigWriteSchema>;

/** 仅供权限切换内部使用。普通详情和列表只解析 enable，绝不暴露待生效的外部配置。 */
export const CollectionPermissionTaskSchema = z.object({
  enable: z.boolean(),
  progress: z.object({
    runId: z.string().min(1),
    actorTmbId: EntityIdStringSchema.optional(),
    step: z.number().int().nonnegative(),
    cursor: EntityIdStringSchema.optional(),
    offset: z.number().int().nonnegative().optional(),
    building: z.boolean().optional(),
    source: z.string().optional(),
    managed: z.object({ patch: ApiDatasetServerPatchSchema }).optional()
  })
});
export type CollectionPermissionTask = z.infer<typeof CollectionPermissionTaskSchema>;
export const CollectionPermissionTaskRowSchema = DatasetReadSchema.pick({ _id: true }).extend({
  teamId: EntityIdSchema,
  collectionPermissionTask: CollectionPermissionTaskSchema
});
export type CollectionPermissionTaskRow = z.infer<typeof CollectionPermissionTaskRowSchema>;

/** 每库串行准备。仅跨批文档同时保留两个游标，整篇就绪时不再保留 dataId。 */
const rebuildBase = z.object({
  runId: z.string().min(1),
  step: z.number().int().nonnegative(),
  tmbId: EntityIdStringSchema,
  vectorModelId: EntityIdStringSchema,
  collectionId: EntityIdStringSchema.optional(),
  dataId: EntityIdStringSchema.optional(),
  affectedDataCount: z.number().int().nonnegative()
});
export const DatasetRebuildTaskSchema = z
  .discriminatedUnion('kind', [
    rebuildBase.extend({ kind: z.literal('embedding'), disableImageIndex: z.boolean() }),
    rebuildBase.extend({ kind: z.literal('synonym'), synonymVersion: z.number().int().positive() })
  ])
  .refine((task) => !task.dataId || !!task.collectionId);
export type DatasetRebuildTask = z.infer<typeof DatasetRebuildTaskSchema>;
export const DatasetRebuildRowSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  rebuildTask: DatasetRebuildTaskSchema.and(z.object({ updatedAt: PersistedDateSchema }))
});
type RebuildScope = { teamId: string; datasetId: string };

/** 团队额度暂停训练决策（临时写入团队内未删除知识库文档，分批暂停完成后清除）。 */
export const DatasetTrainingPauseSchema = z.object({
  status: DatasetCollectionTrainingPausedStatusSchema,
  pausedAt: PersistedDateSchema
});
export type DatasetTrainingPause = z.infer<typeof DatasetTrainingPauseSchema>;

/** 训练提交前守卫窄读模型（删除标记 + 团队暂停决策）。 */
export const DatasetTrainingGateReadSchema = z.object({
  deleteTime: optionalNullToUndefined(PersistedDateSchema),
  trainingPause: optionalNullToUndefined(DatasetTrainingPauseSchema)
});
export type DatasetTrainingGateDTO = {
  /** 知识库存在且未软删除。 */
  active: boolean;
  trainingPause?: DatasetTrainingPause;
};

/** 团队暂停决策回查窄读模型。 */
export const DatasetTrainingPauseRowReadSchema = z.object({
  _id: EntityIdSchema,
  trainingPause: DatasetTrainingPauseSchema
});

/** 知识库领域完整公开仓储契约（DB 无关）。 */
export type DatasetRepository = {
  /** 主库扫描未删除且停滞至少指定毫秒数的任务，无序、无事务。 */
  iterateRebuildTasks: (
    staleAfterMs: number
  ) => AsyncGenerator<z.infer<typeof DatasetRebuildRowSchema>>;
  /** 主库读取，可传事务。无任务或已软删返回 undefined，非法 ID 和损坏的断点抛错。 */
  findRebuildTask: (
    params: RebuildScope & Pick<DbReadOptions, 'tx'>
  ) => Promise<(DatasetRebuildTask & { updatedAt: Date }) | undefined>;
  /** 业务写入与进度在同一事务。无操作、已软删或版本不符返回 false，非法作用域 ID 抛错。 */
  advanceRebuildTask: (
    params: RebuildScope & {
      expected?: DatasetRebuildTask;
      next?: DatasetRebuildTask;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 与索引写入同事务。非法作用域 ID 抛错，已软删、重建中或向量模型已变返回 false。 */
  lockForIndexWrite: (
    params: RebuildScope & { vectorModelId?: string } & DbWriteOptions
  ) => Promise<boolean>;
  /** 训练提交前守卫窄读：按团队与知识库读取删除状态与当前暂停决策；非法 ID 或未命中返回 null。 */
  findTrainingGate: (
    params: { teamId: string; datasetId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingGateDTO | null>;
  /**
   * 训练提交前的知识库级写锁与决策复验：在同一事务内递增 `collectionPermissionVersion` 与删除/暂停决定互斥。
   * `deleteTime` 非空返回 false；未传 `allowPaused` 时存在团队暂停决策也返回 false；非法 ID 返回 false。
   */
  lockForTrainingCommit: (
    params: {
      teamId: string;
      datasetId: string;
      /** 仅用于已提交暂存批次（parseRunId 存在）的转正豁免：允许忽略团队暂停决策继续占锁。 */
      allowPaused?: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /**
   * 原子登记团队训练暂停决定：将同一 `{ status, pausedAt }` 写入团队内全部未软删知识库文档。
   * 返回命中的未删除知识库数量；非法团队 ID 返回 0；不改变各知识库集合的状态。
   */
  setTeamTrainingPause: (
    params: {
      teamId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<number>;
  /**
   * 清除知识库上的训练暂停决定。可按 `datasetId` 收窄到单库，并可选按 `statuses`/`pausedAt` 精确匹配。
   * 非法团队/知识库 ID 或空 `statuses` 返回 0。
   */
  clearTrainingPause: (
    params: {
      teamId: string;
      datasetId?: string;
      statuses?: readonly DatasetCollectionTrainingPausedStatus[];
      pausedAt?: Date;
    } & DbWriteOptions
  ) => Promise<number>;
  /** 主库读取团队当前仍存在的暂停决定（按 `status, pausedAt, _id` 升序取首个）；无决定或非法 ID 返回 undefined。 */
  findTeamTrainingPause: (
    params: { teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingPause | undefined>;
  /** 主库游标扫描仍持有暂停决定的不同团队 ID（去重、升序遍历），供中断恢复。 */
  iterateTrainingPauseTeamIds: () => AsyncGenerator<string>;

  /** 只扫描长期没有推进的任务，事务提交时仍需校验任务编号和步数。 */
  iteratePermissionTasks: (staleAfterMs: number) => AsyncGenerator<CollectionPermissionTaskRow>;
  /** 创建、推进、完成共用一次条件写。expected 缺失只允许创建，next 缺失表示完成。 */
  advancePermissionTask: (
    params: {
      teamId: string;
      datasetId: string;
      expected?: CollectionPermissionTask;
      next?: CollectionPermissionTask;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 只返回已标记的删除根节点，包含父节点已不存在的孤立记录。 */
  iterateDeletionRoots: () => AsyncGenerator<{ _id: string; teamId: string }>;
  /** 按主键查询完整知识库；支持可选团队限定与仅未软删除筛选。 */
  findById: (
    params: { id: string; teamId?: string; activeOnly?: boolean } & DbReadOptions
  ) => Promise<DatasetDTO | null>;

  /** 校验知识库在指定团队内存在且未软删除。 */
  existsActive: (params: { id: string; teamId: string } & DbReadOptions) => Promise<boolean>;

  /** 按主键窄读取知识库名称。 */
  findNameById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<DatasetNameDTO | null>;

  /** 按 ID 列表批量窄读取知识库名称（非法 ID 自动忽略）。 */
  listNamesByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<DatasetNameDTO[]>;

  /** 按 ID 列表批量窄读取知识库名称与简介。 */
  listSummariesByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<DatasetSummaryDTO[]>;

  /** 查询单个未软删除知识库的应用详情实时引用摘要。 */
  findActiveDetailRefById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<DatasetDetailRefDTO | null>;

  /** 按团队与 ID 查询未删除的知识库检索目标；非法 ID 统一返回 null。 */
  findActiveSearchTargetById: (
    params: { datasetId: string; teamId: string } & DbReadOptions
  ) => Promise<DatasetSearchTargetDTO | null>;

  /** 按 ID 列表批量查询未软删除的完整知识库记录。 */
  listActiveByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<DatasetDTO[]>;

  /** 校验并返回指定团队内存在且未软删除的知识库 ID 列表。 */
  findActiveIdsByTeamAndIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 按团队与候选 ID 列表查询未删除的非目录知识库卡片，按 `updateTime` 倒序返回。 */
  listActiveAccessibleCardsByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetAccessibleCardDTO[]>;

  /**
   * 批量补查审计日志关联知识库实时展示元信息：
   * 严格校验 `teamId` 合法性（非法即抛错，避免降级误标 `deleted: true`），并使用容错窄 Read Schema。
   */
  listAuditDisplaysByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetAuditDisplayDTO[]>;

  /** 按团队列举全部知识库 ID（仅投影 `_id`，隔离历史脏字段）。 */
  listIdsByTeam: (params: { teamId: string } & DbReadOptions) => Promise<string[]>;

  /** 按团队列举全部知识库的主键与父级引用（仅投影 `_id`/`parentId`，供团队删库找根节点）。 */
  listIdParentsByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<DatasetIdParentDTO[]>;

  /** 按主键查询节点父级与类型链接信息。 */
  findParentLinkById: (
    params: {
      id: string;
      teamId: string;
      activeOnly?: boolean;
      folderOnly?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetParentLinkDTO | null>;

  /** 按主键查询目录路径节点（仅投影 `_id`/`parentId`/`name`）。 */
  findFolderPathNodeById: (
    params: { id: string; teamId: string; activeOnly?: boolean } & DbReadOptions
  ) => Promise<DatasetFolderPathNodeDTO | null>;

  /** 按单父级或多父级（互斥）查询直接子节点的父级链接信息。 */
  listParentLinksByParent: (
    params: {
      teamId: string;
      activeOnly?: boolean;
      folderOnly?: boolean;
    } & (
      | { parentId?: string | null; parentIds?: never }
      | { parentIds: readonly string[]; parentId?: never }
    ) &
      DbReadOptions
  ) => Promise<DatasetParentLinkDTO[]>;

  /** 批量加载团队内目录层级节点（仅投影 `_id`/`parentId`/`type`/`ancestorIds`，可按 ID 集合收敛）。 */
  listFolderHierarchyNodes: (
    params: {
      teamId: string;
      ids?: readonly string[];
      activeOnly?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetFolderHierarchyNodeDTO[]>;

  /** 利用 `ancestorIds` 索引查询指定祖先目录下的全部活跃后代目录 ID。 */
  listActiveDescendantFolderIdsByAncestor: (
    params: { teamId: string; ancestorId: string } & DbReadOptions
  ) => Promise<string[]>;

  /** 判断指定目录集合下是否存在任一属于候选可读 ID 集合的活跃子知识库。 */
  hasActiveChildInFolders: (
    params: {
      teamId: string;
      folderIds: readonly string[];
      datasetIds: readonly string[];
    } & DbReadOptions
  ) => Promise<boolean>;

  /** 按父级列表批量读取资源树直接子节点（仅投影 `_id`/`parentId`/`inheritPermission`）。 */
  listDirectTreeChildren: (
    params: { teamId: string; parentIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetTreeNodeDTO[]>;

  /** 按父级查询直接子知识库的完整记录。 */
  listByParent: (
    params: { teamId: string; parentId: string } & DbReadOptions
  ) => Promise<DatasetDTO[]>;

  /** 按主键窄读取子树节点（按视图仅投影调用方所需最小字段，不限团队，Fail-Fast 防止静默丢行）。 */
  findSubtreeNodeById: <TView extends DatasetSubtreeNodeView>(
    params: { id: string; view: TView } & DbReadOptions
  ) => Promise<DatasetSubtreeNodeViewMap[TView] | null>;

  /** 按团队与父级窄读取子树直接子节点（按视图仅投影调用方所需最小字段，Fail-Fast 防止静默丢弃后代分支）。 */
  listSubtreeNodesByParent: <TView extends DatasetSubtreeNodeView>(
    params: { teamId: string; parentId: string; view: TView } & DbReadOptions
  ) => Promise<DatasetSubtreeNodeViewMap[TView][]>;

  /** 列出当前用户可见的知识库列表项（旧版 list 接口，保持原有无界查询与排序语义）。 */
  listActiveForList: (
    params: {
      teamId: string;
      access: DatasetAccessScope;
      parentScope: DatasetListParentScope;
      types?: readonly DatasetTypeEnum[];
      creatorTmbIds?: readonly string[];
      searchKey?: string;
      sort?: DatasetListSort;
    } & DbReadOptions
  ) => Promise<DatasetListItemDTO[]>;

  /** 列出可见目录树归并阶段所需的全部可读节点最小父子链接（无界，用于 listV2 目录归并）。 */
  listActiveVisibleLinks: (
    params: {
      teamId: string;
      access: DatasetAccessScope;
      parentScope: DatasetListParentScope;
      types?: readonly DatasetTypeEnum[];
      creatorTmbIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetParentLinkDTO[]>;

  /** 按团队与可见 ID 列表分片回表列表项窄快照。 */
  listActiveListItemsByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetListItemDTO[]>;

  /** 分页查询知识库列表项及总数（listV2 非归并路径）。 */
  findActivePageForList: (
    params: {
      teamId: string;
      access: DatasetAccessScope;
      parentScope: DatasetListParentScope;
      types?: readonly DatasetTypeEnum[];
      creatorTmbIds?: readonly string[];
      searchKey?: string;
      sort?: DatasetListSort;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: DatasetListItemDTO[] }>;

  /** 运维后台分页查询知识库列表（按 `_id` 倒序，无软删除过滤）。 */
  findAdminPage: (
    params: {
      teamId?: string;
      datasetId?: string;
      datasetName?: string;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: DatasetAdminListItemDTO[] }>;

  /** 按显式条件统计知识库数量（不隐式追加 `deleteTime: null`，由 `activeOnly` 显式控制）。 */
  count: (
    params: {
      teamId?: string;
      teamIds?: readonly string[];
      type?: DatasetTypeEnum;
      excludeFolder?: boolean;
      activeOnly?: boolean;
    } & DbReadOptions
  ) => Promise<number>;

  /** 读取权限同步抓取前所需的知识库上下文，经与锁库复核一致的 Read Schema 归一化 `apiDatasetServer`。 */
  findPermissionSyncContext: (
    params: { datasetId: string; teamId: string } & DbReadOptions
  ) => Promise<DatasetPermissionSyncContextDTO | null>;

  /** 锁住知识库文档并递增 `collectionPermissionVersion`，返回最新 `apiDatasetServer` 快照。 */
  bumpCollectionPermissionVersion: (
    params: { datasetId: string; teamId: string } & DbWriteOptions
  ) => Promise<DatasetPermissionLockDTO | null>;

  /** 锁住知识库文档并递增 `collectionPermissionVersion`，仅返回集合权限开关标志。 */
  lockCollectionPermissionFlag: (
    params: { datasetId: string; teamId: string } & DbWriteOptions
  ) => Promise<(DatasetCollectionPermissionFlagDTO & { rebuilding?: boolean }) | null>;

  /** 仅读取单个知识库的集合权限开关标志（隔离无关脏字段）。 */
  findCollectionPermissionFlag: (
    params: { datasetId: string; teamId: string } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionFlagDTO | null>;

  /** 按 ID 列表批量仅读取集合权限开关标志（用于 ACL 短路判定，隔离无关脏字段）。 */
  listCollectionPermissionFlagsByIds: (
    params: { datasetIds: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionFlagDTO[]>;

  /** 仅读取单个知识库的外部来源配置（支持可选团队与活跃筛选）。 */
  findApiServerById: (
    params: { datasetId: string; teamId?: string; activeOnly?: boolean } & DbReadOptions
  ) => Promise<DatasetApiServerDTO | null>;

  /** 读取权限同步作业目标的团队与外部来源配置。 */
  findPermissionSyncTarget: (
    params: { datasetId: string; activeOnly?: boolean } & DbReadOptions
  ) => Promise<DatasetPermissionSyncTargetDTO | null>;

  /** 读取成员交接所需的集合权限开关与外部来源配置（非事务路径）。 */
  findCollectionPermissionMeta: (
    params: { datasetId: string; teamId: string } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionMetaDTO | null>;

  /** 锁住知识库文档并递增 `collectionPermissionVersion`，返回集合权限开关与外部来源配置。 */
  lockCollectionPermissionMeta: (
    params: { datasetId: string; teamId: string } & DbWriteOptions
  ) => Promise<DatasetCollectionPermissionMetaDTO | null>;

  /** 读取知识库类型与外部来源配置（用于跨树权限同步根节点判定）。 */
  findTypeAndApiServer: (
    params: { datasetId: string; teamId: string } & DbReadOptions
  ) => Promise<DatasetTypeApiServerDTO | null>;

  /** 锁住知识库文档并递增 `collectionPermissionVersion`，返回配置更新事务决策所需的最小状态。 */
  lockPermissionUpdateState: (
    params: { datasetId: string; teamId: string } & DbWriteOptions
  ) => Promise<DatasetPermissionUpdateLockDTO | null>;

  /** 按团队与父级列表批量读取直接子知识库的继承与托管状态（供跨树同步按层展开）。 */
  listCollectionPermissionStatesByParents: (
    params: { teamId: string; parentIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionStateDTO[]>;

  /** 主库中启用自动同步的有效计划；给定 ID 时只核对这批调度。 */
  iterateAutoSyncSchedules: (ids?: readonly string[]) => AsyncGenerator<DatasetSyncSchedule>;
  /** 按旧时间推进计划，避免覆盖期间关闭、重开或已被其他实例处理的计划。 */
  advanceAutoSync: (
    params: {
      datasetId: string;
      expected: Date | null;
      next: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 锁住知识库文档并递增 `syncScopeVersion`，返回最新 `syncAll` 标记。 */
  bumpSyncScopeVersion: (
    params: { datasetId: string; teamId: string } & DbWriteOptions
  ) => Promise<DatasetSyncScopeDTO | null>;

  /** 批量查询指定团队内活跃知识库的向量模型引用。 */
  listActiveIndexModelRefsByIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetIndexModelRefDTO[]>;

  /** 读取切换向量模型所需的知识库窄快照（支持按批量替换模式控制是否投影历史模型名字段）。 */
  findActiveForEmbeddingSwitch: (
    params: {
      teamId: string;
      datasetId: string;
      excludeFolder?: boolean;
      includeLegacyModelNames?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetEmbeddingSwitchDTO | null>;

  /** 更新知识库向量模型 ID，并在视觉能力不可用时同步关闭 `chunkSettings.imageIndex`。 */
  updateEmbeddingModel: (
    params: {
      teamId: string;
      datasetId: string;
      excludeFolder?: boolean;
      vectorModelId: string;
      disableImageIndex?: boolean;
      modelIssues?: DatasetModelIssueWriteInput[];
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 流式读取活跃非目录知识库的模型引用槽位，支持按模型 ID 大小写不敏感收敛候选集。 */
  iterateModelReferences: (
    params: { teamId: string; modelIds?: readonly string[]; sortById?: boolean } & DbReadOptions
  ) => AsyncGenerator<DatasetModelReferenceSlotRowDTO>;

  /** 流式读取模型批量替换所需的活跃非目录知识库槽位与审计元信息。 */
  iterateModelReplacementRows: (
    params: { teamId: string; modelIds?: readonly string[] } & DbReadOptions
  ) => AsyncGenerator<DatasetModelReplacementRowDTO>;

  /** 按团队与主键重新读取单条知识库的模型替换槽位与审计元信息（供写冲突重试）。 */
  findModelReplacementRow: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetModelReplacementRowDTO | null>;

  /** 基于精确 CAS 预期态原子更新活跃非目录知识库的文本/视觉模型 ID。 */
  updateLanguageModelReferences: (
    params: {
      teamId: string;
      datasetId: string;
      expected: {
        agentModelId: DatasetModelSlotExpectedState;
        vlmModelId: DatasetModelSlotExpectedState;
        vectorModelId?: DatasetModelSlotExpectedState;
      };
      next: { agentModelId?: string; vlmModelId?: string };
      modelIssues?: DatasetModelIssueWriteInput[];
    } & DbWriteOptions
  ) => Promise<boolean>;

  listModelIssueCandidates: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<DatasetModelIssueCandidateDTO[]>;
  findModelIssueScanPage: (params: {
    teamId?: string;
    afterDatasetId?: string;
    modelIds: readonly string[];
    existingOnly: boolean;
    limit: number;
  }) => Promise<DatasetModelIssueScanRowDTO[]>;
  updateModelIssuesIfCurrent: (params: {
    expected: DatasetModelIssueScanRowDTO;
    handledModelIds: readonly string[];
    issues: DatasetModelIssueWriteInput[];
    existingOnly: boolean;
  }) => Promise<void>;

  /** 读取单个活跃知识库的向量局部索引生命周期元数据。 */
  findActiveVectorData: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetVectorDataRowDTO | null>;

  /** 批量读取活跃知识库的向量局部索引生命周期元数据。 */
  listActiveVectorDataByIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetVectorDataRowDTO[]>;

  /** 更新指定向量提供商的局部索引状态与检查时间（`pending` 态带并发防重入 CAS 条件）。 */
  updateVectorIndexState: (
    params: {
      teamId: string;
      datasetId: string;
      field: DatasetVectorIndexField;
      state: DatasetVectorIndexState;
      expectedCheckedAt?: Date;
      checkedAt?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 创建知识库或目录，返回完整归一化 DTO。 */
  create: (params: { data: CreateDatasetWriteInput } & DbWriteOptions) => Promise<DatasetDTO>;

  /** 局部更新知识库基础属性与第三方配置（含 VLM `$unset` 与按叶路径局部合并 `apiDatasetServerPatch`）。 */
  updateConfigById: (
    params: { id: string; data: UpdateDatasetConfigWriteInput } & DbWriteOptions
  ) => Promise<boolean>;

  /**
   * 按团队、站点和更新时间认领一次重建，与旧集合标记在同一事务提交。
   * 非法 ID 抛错。未命中、已软删、非站点、版本过期或无待办时返回 false。
   */
  consumeWebsiteRebuild: (
    params: { datasetId: string; teamId: string; updateTime: Date } & DbWriteOptions
  ) => Promise<boolean>;

  /** 移动知识库或目录：更新 `parentId`、`updateTime` 以及可选的 `ancestorIds` 与 `inheritPermission`。 */
  moveById: (
    params: {
      id: string;
      parentId: string | null;
      ancestorIds?: readonly string[];
      inheritPermission?: boolean;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 批量重写后代文件夹的 `ancestorIds` 路径数组。 */
  bulkUpdateFolderAncestorIds: (
    params: {
      teamId: string;
      updates: readonly { id: string; ancestorIds: readonly string[] }[];
    } & DbWriteOptions
  ) => Promise<void>;

  /** 设置知识库的 `inheritPermission` 继承开关。 */
  setInheritPermission: (
    params: { id: string; teamId?: string; inheritPermission: boolean } & DbWriteOptions
  ) => Promise<boolean>;

  /** 置位知识库的 `collectionPermissionEnabled` 集合级权限开关。 */
  setCollectionPermissionEnabled: (
    params: { datasetId: string; enabled: boolean } & DbWriteOptions
  ) => Promise<boolean>;

  /** 递增 API 知识库的同步范围版本，并按需同步更新 `syncAll`。 */
  updateSyncScope: (
    params: { teamId: string; datasetId: string; syncAll?: boolean } & DbWriteOptions
  ) => Promise<void>;

  /** 更新知识库自动同步开关 `autoSync`。 */
  setAutoSync: (
    params: { datasetId: string; autoSync: boolean } & DbWriteOptions
  ) => Promise<boolean>;

  /** 列举离职成员在指定团队内拥有的全部知识库交接摘要（含软删除态以便交接全量所有权）。 */
  listTransferItemsByOwner: (
    params: { teamId: string; tmbId: string } & DbReadOptions
  ) => Promise<DatasetTransferItemDTO[]>;

  /** 转移单个知识库所有权，并按需同步更新 `inheritPermission`；传入 `teamId`/`fromTmbId` 时执行原子 CAS 校验。 */
  transferOwnerById: (
    params: {
      id: string;
      teamId?: string;
      fromTmbId?: string;
      newOwnerTmbId: string;
      inheritPermission?: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 批量将指定团队内归属 `fromTmbId` 的知识库集合转移给 `toTmbId`，返回修改条数。 */
  transferOwnerByIds: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      fromTmbId: string;
      toTmbId: string;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 软删除标记知识库（设置 `deleteTime`）；不传 `datasetIds` 时标记团队内全部知识库。 */
  markDeleted: (
    params: {
      teamId: string;
      datasetIds?: readonly string[];
      deleteTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 筛出指定团队与 ID 列表中已被标记软删除（`deleteTime` 非空）的知识库 ID 列表。 */
  listDeletedIdsByIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 按团队与 ID 列表物理删除知识库，返回删除条数。 */
  deleteByIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
};
