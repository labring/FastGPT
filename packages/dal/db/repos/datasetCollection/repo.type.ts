import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  ParagraphChunkAIModeEnum,
  type TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetCollectionParseStatusSchema,
  DatasetRetrainSettingsReadSchema,
  DatasetRetrainSettingsSchema,
  DatasetCollectionTrainingPausedStatusSchema,
  DatasetCollectionTrainingStatusSchema,
  DatasetCollectionTypeWriteSchema,
  TrainingModeWriteSchema,
  type CollectionTagFilterItem,
  type CollectionTagValueType,
  type DatasetCollectionParsePayload,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 文档训练轮次状态写契约枚举（驱动 Worker 领取、暂停与恢复状态机，不可静默降级）。 */
const DatasetCollectionTrainingStatusWriteSchema = strictEnum(
  DatasetCollectionTrainingStatusSchema.enum,
  {
    reason: '文档训练轮次状态决定 Worker 领取、暂停与恢复状态机，不可静默降级'
  }
);

/** 文档训练暂停状态写契约枚举。 */
export const DatasetCollectionTrainingPausedStatusWriteSchema = strictEnum(
  DatasetCollectionTrainingPausedStatusSchema.enum,
  {
    reason: '文档训练暂停状态用于额度暂停与恢复分发，不可静默降级'
  }
);

/** 文档解析状态写契约枚举。 */
const DatasetCollectionParseStatusWriteSchema = strictEnum(
  DatasetCollectionParseStatusSchema.enum,
  {
    reason: '文档解析状态决定解析队列执行与失败重试状态机，不可静默降级'
  }
);

/** 读侧可选训练轮次状态（历史或跨版本未知状态降级为 undefined，保留列表/状态展示记录）。 */
const DatasetCollectionTrainingStatusReadFallbackSchema = optionalFallbackEnum(
  DatasetCollectionTrainingStatusSchema.enum
);

/** 读侧可选解析状态（历史或跨版本未知状态降级为 undefined，保留列表/状态展示记录）。 */
const DatasetCollectionParseStatusReadFallbackSchema = optionalFallbackEnum(
  DatasetCollectionParseStatusSchema.enum
);

/** 集合持久化标签值读模型（兼容历史 ObjectId/字符串形态的 tagId 与混合标量/数组值）。 */
const DatasetCollectionStoredTagValueSchema = z.object({
  tagId: z.preprocess(
    (value) =>
      typeof value === 'string'
        ? value
        : value !== null &&
            value !== undefined &&
            typeof value === 'object' &&
            'toHexString' in value
          ? String(value)
          : value,
    z.string()
  ),
  value: z.union([z.string(), z.number(), z.array(z.string())])
});

/** 集合持久化的混合标签元素（旧格式字符串标签或新格式 `{ tagId, value }`）。 */
export const DatasetCollectionStoredTagSchema = z.union([
  z.string(),
  DatasetCollectionStoredTagValueSchema
]);
export type DatasetCollectionStoredTag = string | CollectionTagValueType;

/**
 * 集合读侧标签列表（逐元素兼容历史空标签值或脏元素）：
 * 对 `{ tagId, value: null }`、`null` 等无法匹配 `DatasetCollectionStoredTagSchema` 的历史元素
 * 仅跳过该元素本身，保留同记录中其余合法标签且不淘汰整条集合记录；写路径仍使用严格 `DatasetCollectionStoredTagSchema`。
 */
export const DatasetCollectionReadTagsSchema = optionalNullToUndefined(
  z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = DatasetCollectionStoredTagSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    })
  )
);

/** 文档本轮训练持久化状态读模型。 */
export const DatasetCollectionTrainingReadSchema = z.object({
  status: DatasetCollectionTrainingStatusWriteSchema,
  pausedAt: optionalNullToUndefined(PersistedDateSchema),
  parse: optionalNullToUndefined(
    z.object({
      status: DatasetCollectionParseStatusWriteSchema,
      errorMsg: optionalNullToUndefined(z.string()),
      rawTextS3Key: optionalNullToUndefined(z.string().min(1)),
      pendingName: optionalNullToUndefined(z.string()),
      clearBeforePromote: optionalNullToUndefined(z.boolean()),
      retrainSettings: optionalNullToUndefined(DatasetRetrainSettingsReadSchema),
      parseRunId: optionalNullToUndefined(z.string().min(1)),
      stagedCount: optionalNullToUndefined(z.number().int().nonnegative()),
      nextPromoteSeq: optionalNullToUndefined(z.number().int().nonnegative()),
      pendingHashRawText: optionalNullToUndefined(z.string())
    })
  ),
  usageId: EntityIdSchema,
  runId: optionalNullToUndefined(z.string()),
  runningItems: optionalNullToUndefined(z.record(z.string(), TrainingModeWriteSchema)),
  revision: z.number().int().nonnegative()
});
export type DatasetCollectionTrainingDTO = z.infer<typeof DatasetCollectionTrainingReadSchema>;

/** 文档训练状态写契约（用于批量创建预置解析任务）。 */
export const DatasetCollectionTrainingWriteSchema = z.object({
  status: DatasetCollectionTrainingStatusWriteSchema,
  pausedAt: PersistedDateSchema.optional(),
  parse: z
    .object({
      status: DatasetCollectionParseStatusWriteSchema,
      errorMsg: z.string().optional(),
      rawTextS3Key: z.string().min(1).optional(),
      pendingName: z.string().optional(),
      clearBeforePromote: z.boolean().optional(),
      retrainSettings: DatasetRetrainSettingsSchema.optional(),
      parseRunId: z.string().min(1).optional(),
      stagedCount: z.number().int().nonnegative().optional(),
      nextPromoteSeq: z.number().int().nonnegative().optional(),
      pendingHashRawText: z.string().optional()
    })
    .optional(),
  usageId: EntityIdStringSchema,
  runId: z.string().optional(),
  runningItems: z.record(z.string(), TrainingModeWriteSchema).optional(),
  revision: z.number().int().nonnegative()
});

/** 集合父级 ID 归一化（缺失或空串归一为 null）。 */
const ParentIdReadSchema = z.preprocess(
  (value) => (value === undefined || value === '' ? null : value),
  EntityIdSchema.nullable()
);

/**
 * 知识库集合领域完整读模型契约：
 * - 统一将实体 ID 归一为小写 24-hex 字符串；
 * - 刻意不暴露内部排序键 `nameSortKey`，防止泄露至详情/列表/引用出参；
 * - 保留 `inheritPermission` / `metadata` / `tags` 的可选三态语义，不伪造默认值。
 */
export const DatasetCollectionReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: ParentIdReadSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  datasetId: EntityIdSchema,

  type: DatasetCollectionTypeWriteSchema,
  name: z.string(),
  tags: DatasetCollectionReadTagsSchema,

  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),

  fileId: optionalNullToUndefined(z.string()),
  chunkImagePrefixId: optionalNullToUndefined(z.string()),
  rawLink: optionalNullToUndefined(z.string()),
  apiFileId: optionalNullToUndefined(z.string()),
  externalFileId: optionalNullToUndefined(z.string()),
  externalFileUrl: optionalNullToUndefined(z.string()),

  rawTextLength: optionalNullToUndefined(z.number()),
  hashRawText: optionalNullToUndefined(z.string()),
  parseIncomplete: optionalNullToUndefined(z.boolean()),

  metadata: optionalNullToUndefined(z.record(z.string(), z.unknown())),
  forbid: optionalNullToUndefined(z.boolean()),
  inheritPermission: optionalNullToUndefined(z.boolean()),

  customPdfParse: optionalNullToUndefined(z.boolean()),
  apiFileParentId: optionalNullToUndefined(z.string()),
  syncChildren: optionalNullToUndefined(z.boolean()),
  training: optionalNullToUndefined(DatasetCollectionTrainingReadSchema),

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
export type DatasetCollectionDTO = z.infer<typeof DatasetCollectionReadSchema>;

/* ============ 最小窄视图 Read Schemas ============ */

/** 仅含主键的窄 Read Schema。 */
export const DatasetCollectionIdReadSchema = DatasetCollectionReadSchema.pick({
  _id: true
});
export type DatasetCollectionIdDTO = z.infer<typeof DatasetCollectionIdReadSchema>;

/** 集合所属 datasetId 窄 Read Schema。 */
export const DatasetCollectionDatasetIdReadSchema = z.object({
  datasetId: optionalNullToUndefined(EntityIdSchema)
});

/** 集合主键 + 所属知识库 ID 窄 Read Schema。 */
export const DatasetCollectionIdDatasetReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  datasetId: true
});
export type DatasetCollectionIdDatasetDTO = z.infer<typeof DatasetCollectionIdDatasetReadSchema>;

export type DatasetCollectionTrainingPageDTO = {
  collectionId: string;
  datasetId: string;
  /** 未提交暂存批次且 `training.parse.status === 'active'`，团队暂停可直接原地暂停。 */
  parseActive: boolean;
};

/** 团队训练暂停决定版本号（每次登记/替换单调递增）。 */
export const DatasetTrainingPauseVersionSchema = z.number().int().nonnegative();

/** 团队额度暂停训练决策：按团队持久化单条带版本的决定，供分页、恢复与 Worker 共同校验。 */
export const DatasetTrainingPauseSchema = z.object({
  status: DatasetCollectionTrainingPausedStatusSchema,
  pausedAt: PersistedDateSchema,
  version: DatasetTrainingPauseVersionSchema
});
export type DatasetTrainingPause = z.infer<typeof DatasetTrainingPauseSchema>;

/** 团队暂停决定完整状态（含清除后保留的版本与门禁版本，供恢复版本绑定与团队清理）。 */
export const DatasetTrainingPauseStateSchema = z
  .object({
    status: optionalNullToUndefined(DatasetCollectionTrainingPausedStatusSchema),
    pausedAt: optionalNullToUndefined(PersistedDateSchema),
    version: DatasetTrainingPauseVersionSchema,
    gateVersion: DatasetTrainingPauseVersionSchema
  })
  .transform(({ version, gateVersion, ...optional }) => ({
    version,
    gateVersion,
    ...omitUndefinedFields(optional)
  }));
export type DatasetTrainingPauseState = z.infer<typeof DatasetTrainingPauseStateSchema>;

/** 团队暂停恢复扫描窄读模型。 */
export const DatasetTrainingPauseTeamRowSchema = z.object({
  teamId: EntityIdSchema
});

/** 暂停决定身份（精确匹配每轮决定，防止旧分页或旧恢复跨过终止/替换）。 */
export type DatasetTrainingPauseIdentity = {
  teamId: string;
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt: Date;
  version: number;
};

/** OceanBase 有界编排与团队暂停协调契约（编译期由 `OceanBaseDatasetCollectionRepository` 完整实现）。 */
export type DatasetCollectionTrainingOrchestrationOperations = {
  /** 按集合暂停身份守卫更新训练状态；`resume && resumeFrom` 时仅身份一致才恢复。 */
  bumpTrainingWithPauseGuard: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      resume?: boolean;
      resumeFrom?: DatasetCollectionTrainingPauseIdentity;
      activateParse?: boolean;
      parsePayload?: DatasetCollectionParsePayload;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /**
   * 按有界集合 ID 批次撤销活跃训练提交权（清空 `runId`/`runningItems`、递增 `revision`）。
   * 仅更新仍持有 `runId` 或 `runningItems` 的活跃未删除集合，保证重放幂等；超 500 条抛 `RangeError`。
   */
  revokeActiveTrainingCollections: (
    params: { teamId: string; collectionIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  /** 校验当前执行权并原子暂停触发集合，返回所属知识库 ID；失权或已恢复返回 null。 */
  pauseOwnedTrainingRunWithDatasetId: (
    params: {
      teamId: string;
      collectionId: string;
      runId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<string | null>;
  /**
   * 按 `_id` 升序游标分页读取团队活跃训练集合（`deleteTime: null`）；`datasetIds` 超 500 条抛 `RangeError`。
   * `includeParsing = false`（默认）排除已提交暂存批次（存在 `parseRunId`）的转正集合。
   */
  listActiveTeamTrainingPageForOrchestration: (
    params: {
      teamId: string;
      afterId?: string;
      limit: number;
      datasetIds?: readonly string[];
      includeParsing?: boolean;
    } & DbReadOptions
  ) => Promise<{
    items: DatasetCollectionTrainingPageDTO[];
    nextCursor?: string;
  }>;
  /** 按有界集合 ID 批次原地暂停本团队活跃训练集合（排除 `parseRunId`）；超 500 条抛 `RangeError`。 */
  pauseTeamTrainingCollectionsForOrchestration: (
    params: {
      teamId: string;
      collectionIds: readonly string[];
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<number>;
  /** 原子登记/替换团队暂停决定（单行 upsert，`version` 单调递增）；非法 ID 返回 null。 */
  setTeamTrainingPause: (
    params: {
      teamId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<DatasetTrainingPause | null>;
  /** 按精确身份（`status + pausedAt + version`）清除暂停决定；仅命中本轮决定返回 true。 */
  clearTrainingPause: (params: DatasetTrainingPauseIdentity & DbWriteOptions) => Promise<boolean>;
  /** 按精确身份条件递增 `gateVersion`，与恢复终止/新暂停替换串行化。 */
  touchTeamTrainingPause: (
    params: DatasetTrainingPauseIdentity & DbWriteOptions
  ) => Promise<boolean>;
  /** 按版本号条件递增 `gateVersion`，供恢复批次与并发新暂停/替换争用同一行。 */
  touchTeamTrainingPauseVersion: (
    params: {
      teamId: string;
      version: number;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 主库读取当前活跃暂停决定；无决定或非法 ID 返回 undefined。 */
  findTeamTrainingPause: (
    params: { teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingPause | undefined>;
  /** 主库读取完整暂停状态（含清除后保留的 `version` / `gateVersion`）。 */
  findTeamTrainingPauseState: (
    params: { teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingPauseState | undefined>;
  /** 主库游标扫描仍持有活跃暂停决定的不同团队 ID（按 `status, team_id` 升序）。 */
  iterateTrainingPauseTeamIds: (options?: Pick<DbReadOptions, 'tx'>) => AsyncGenerator<string>;
  /** Worker 提交前门禁写锁：无活跃暂停决定时条件创建/递增 `gateVersion`。 */
  lockTrainingGate: (params: { teamId: string } & DbWriteOptions) => Promise<boolean>;
  /** 按团队主键幂等删除暂停决定记录（含已清除但保留版本的行）；非法 ID 返回 0。 */
  deleteTrainingPauseByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};

/** 集合主键 + 父级引用窄 Read Schema。 */
export const DatasetCollectionIdParentReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true
});
export type DatasetCollectionIdParentDTO = z.infer<typeof DatasetCollectionIdParentReadSchema>;

/** 集合主键 + 类型窄 Read Schema。 */
export const DatasetCollectionIdTypeReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  type: true
});
export type DatasetCollectionIdTypeDTO = z.infer<typeof DatasetCollectionIdTypeReadSchema>;

/** 集合名称窄 Read Schema。 */
export const DatasetCollectionNameReadSchema = z.object({
  name: optionalNullToUndefined(z.string())
});

/** 目录层级校验与移动深度检查窄 Read Schema。 */
export const DatasetCollectionParentLinkReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  type: true
});
export type DatasetCollectionParentLinkDTO = z.infer<typeof DatasetCollectionParentLinkReadSchema>;

/** 面包屑路径节点窄 Read Schema。 */
export const DatasetCollectionPathNodeReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  name: true,
  parentId: true
});
export type DatasetCollectionPathNodeDTO = z.infer<typeof DatasetCollectionPathNodeReadSchema>;

/** 集合权限树遍历窄 Read Schema（保留历史缺失 inheritPermission 语义，缺失 parentId 归一为 null）。 */
export const DatasetCollectionTreeNodeReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  inheritPermission: true
});
export type DatasetCollectionTreeNodeDTO = z.infer<typeof DatasetCollectionTreeNodeReadSchema>;

/** 批量移动前源状态核验窄 Read Schema。 */
export const DatasetCollectionMoveSourceStateReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  type: true,
  inheritPermission: true
});
export type DatasetCollectionMoveSourceStateDTO = z.infer<
  typeof DatasetCollectionMoveSourceStateReadSchema
>;

/** 根级继承态集合权限同步窄 Read Schema。 */
export const DatasetCollectionRootPermissionNodeReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  type: true,
  tmbId: true
});
export type DatasetCollectionRootPermissionNodeDTO = z.infer<
  typeof DatasetCollectionRootPermissionNodeReadSchema
>;

/** 集合权限解析与目录可见性窄 Read Schema。 */
export const DatasetCollectionPermissionItemReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  datasetId: true,
  tmbId: true,
  parentId: true,
  inheritPermission: true,
  type: true
});
export type DatasetCollectionPermissionItemDTO = z.infer<
  typeof DatasetCollectionPermissionItemReadSchema
>;

/** 创建集合时权限来源核验窄 Read Schema。 */
export const DatasetCollectionPermissionSourceReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  tmbId: true,
  parentId: true,
  type: true,
  inheritPermission: true
});
export type DatasetCollectionPermissionSourceDTO = z.infer<
  typeof DatasetCollectionPermissionSourceReadSchema
>;

/** 集合子树基础信息窄 Read Schema（对应 `findCollectionAndChild` 默认视图）。 */
export const DatasetCollectionBasicMetaReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  name: true,
  metadata: true
});
export type DatasetCollectionBasicMetaDTO = z.infer<typeof DatasetCollectionBasicMetaReadSchema>;

/** 集合删除子树明细窄 Read Schema（对应 `collection/delete` 清理与同步收口）。 */
export const DatasetCollectionDeleteDetailReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  teamId: true,
  name: true,
  type: true,
  datasetId: true,
  fileId: true,
  metadata: true,
  parentId: true,
  apiFileId: true,
  apiFileParentId: true
});
export type DatasetCollectionDeleteDetailDTO = z.infer<
  typeof DatasetCollectionDeleteDetailReadSchema
>;

/** 子树遍历最小窄视图映射。 */
export type DatasetCollectionSubtreeNodeViewMap = {
  idDataset: DatasetCollectionIdDatasetDTO;
  basicMeta: DatasetCollectionBasicMetaDTO;
  deleteDetail: DatasetCollectionDeleteDetailDTO;
  full: DatasetCollectionDTO;
};
export type DatasetCollectionSubtreeNodeView = keyof DatasetCollectionSubtreeNodeViewMap;

/** 删除集合前回收临时解析原文 S3 对象的窄 Read Schema。 */
export const DatasetCollectionParseRawTextKeyReadSchema = z.object({
  _id: EntityIdSchema,
  datasetId: EntityIdSchema,
  fileId: optionalNullToUndefined(z.string()),
  training: optionalNullToUndefined(
    z.object({
      parse: optionalNullToUndefined(
        z.object({
          rawTextS3Key: optionalNullToUndefined(z.string().min(1))
        })
      )
    })
  )
});
export type DatasetCollectionParseRawTextKeyDTO = z.infer<
  typeof DatasetCollectionParseRawTextKeyReadSchema
>;

/** 删库/清空知识库资源回收窄 Read Schema。 */
export const DatasetCollectionCleanupTargetReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  fileId: true,
  metadata: true,
  chunkImagePrefixId: true
}).extend({
  training: optionalNullToUndefined(
    z.object({
      parse: optionalNullToUndefined(
        z.object({
          rawTextS3Key: optionalNullToUndefined(z.string().min(1))
        })
      )
    })
  )
});
export type DatasetCollectionCleanupTargetDTO = z.infer<
  typeof DatasetCollectionCleanupTargetReadSchema
>;

/** 召回反查来源展示窄 Read Schema（对齐 `datasetCollectionSelectField`，未知或缺失集合类型单独降级为 undefined，避免整条召回来源被丢弃）。 */
export const DatasetCollectionRecallSourceReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  name: true,
  fileId: true,
  rawLink: true,
  apiFileId: true,
  externalFileId: true,
  externalFileUrl: true
}).extend({
  type: optionalFallbackEnum(DatasetCollectionTypeEnum)
});
export type DatasetCollectionRecallSourceDTO = z.infer<
  typeof DatasetCollectionRecallSourceReadSchema
>;

/** 集合列表页窄 Read Schema（严格对齐 `listV2` 投影，绝不透出 `nameSortKey`）。 */
export const DatasetCollectionListItemReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  tmbId: true,
  name: true,
  type: true,
  forbid: true,
  createTime: true,
  updateTime: true,
  trainingType: true,
  fileId: true,
  rawLink: true,
  tags: true,
  externalFileId: true,
  apiFileId: true,
  syncChildren: true
}).extend({
  training: optionalNullToUndefined(
    z.object({
      status: DatasetCollectionTrainingStatusReadFallbackSchema,
      parse: optionalNullToUndefined(
        z.object({
          status: DatasetCollectionParseStatusReadFallbackSchema
        })
      )
    })
  )
});
export type DatasetCollectionListItemDTO = z.infer<typeof DatasetCollectionListItemReadSchema>;

/** API 知识库结构规划阶段使用的最小树关系与同步范围窄 Read Schema（隔离 tags/training 等无关历史脏字段）。 */
export const DatasetCollectionSyncPlanSnapshotReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  type: true,
  name: true,
  apiFileId: true,
  apiFileParentId: true,
  inheritPermission: true,
  syncChildren: true,
  metadata: true
});
export type DatasetCollectionSyncPlanSnapshotDTO = z.infer<
  typeof DatasetCollectionSyncPlanSnapshotReadSchema
>;

/** API 知识库同步删除阶段使用的最小树关系与资源清理窄 Read Schema（隔离 tags/training 等无关脏字段）。 */
export const DatasetCollectionSyncDeleteSnapshotReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  parentId: true,
  type: true,
  apiFileId: true,
  fileId: true,
  metadata: true
});
export type DatasetCollectionSyncDeleteSnapshotDTO = z.infer<
  typeof DatasetCollectionSyncDeleteSnapshotReadSchema
>;

/** API 集合导入快照窄 Read Schema。 */
export const DatasetCollectionApiImportRowReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  apiFileId: true,
  apiFileParentId: true,
  parentId: true,
  type: true,
  inheritPermission: true,
  metadata: true,
  syncChildren: true
});
export type DatasetCollectionApiImportRowDTO = z.infer<
  typeof DatasetCollectionApiImportRowReadSchema
>;

/** API 集合同步状态展示窄 Read Schema。 */
export const DatasetCollectionApiSyncStateRowReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  name: true,
  apiFileId: true,
  apiFileParentId: true,
  parentId: true,
  type: true,
  syncChildren: true,
  metadata: true
});
export type DatasetCollectionApiSyncStateRowDTO = z.infer<
  typeof DatasetCollectionApiSyncStateRowReadSchema
>;

/** API 集合权限同步与删除边界解析窄 Read Schema。 */
export const DatasetCollectionPermissionSyncRowReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  apiFileId: true,
  apiFileParentId: true,
  type: true,
  parentId: true,
  inheritPermission: true,
  metadata: true
});
export type DatasetCollectionPermissionSyncRowDTO = z.infer<
  typeof DatasetCollectionPermissionSyncRowReadSchema
>;

/** API 目录实时同步范围标志窄 Read Schema。 */
export const DatasetCollectionSyncChildrenFlagReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  syncChildren: true
});
export type DatasetCollectionSyncChildrenFlagDTO = z.infer<
  typeof DatasetCollectionSyncChildrenFlagReadSchema
>;

/** 集合归档下载窄 Read Schema。 */
export const DatasetCollectionArchiveItemReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  parentId: true,
  name: true,
  type: true,
  fileId: true
});
export type DatasetCollectionArchiveItemDTO = z.infer<
  typeof DatasetCollectionArchiveItemReadSchema
>;

/**
 * 审计日志资源补查容错展示窄 Read Schema：
 * 仅要求 `_id` 合法，展示字段（`name`/`type`/`datasetId`）若存在历史脏值则独立回退为 `undefined`，
 * 避免 `parseList` 丢弃存活文档导致审计日志误标 `deleted: true`。
 */
const optionalAuditDisplayStringSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value : undefined),
  z.string().optional()
);
const optionalAuditDisplayEntityIdSchema = z.preprocess((value) => {
  const parsed = EntityIdSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}, z.string().optional());

export const DatasetCollectionAuditDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  type: optionalFallbackEnum(DatasetCollectionTypeEnum),
  datasetId: optionalAuditDisplayEntityIdSchema
});
export type DatasetCollectionAuditDisplayDTO = z.infer<
  typeof DatasetCollectionAuditDisplayReadSchema
>;

/** 标签筛选候选与标签变更读取窄 Read Schema（保留原始混合 tags 数组元素，不因脏项丢弃文档）。 */
export const DatasetCollectionTagCandidateReadSchema = z.object({
  _id: EntityIdSchema,
  tags: optionalNullToUndefined(z.array(z.unknown()))
});
export type DatasetCollectionTagCandidateDTO = z.infer<
  typeof DatasetCollectionTagCandidateReadSchema
>;

/** 标签写入前归属校验 + 快照读取窄 Read Schema。 */
export const DatasetCollectionTagSnapshotReadSchema = z.object({
  _id: EntityIdSchema,
  datasetId: EntityIdSchema,
  tags: optionalNullToUndefined(z.array(z.unknown()))
});
export type DatasetCollectionTagSnapshotDTO = z.infer<
  typeof DatasetCollectionTagSnapshotReadSchema
>;

/** 训练进度查询窄 Read Schema（详情页与训练明细页共用）。 */
export const DatasetCollectionTrainingStatusReadSchema = z.object({
  _id: EntityIdSchema,
  training: optionalNullToUndefined(
    z.object({
      status: DatasetCollectionTrainingStatusReadFallbackSchema,
      parse: optionalNullToUndefined(
        z.object({
          status: DatasetCollectionParseStatusReadFallbackSchema
        })
      ),
      runId: optionalNullToUndefined(z.string()),
      runningItems: optionalNullToUndefined(z.record(z.string(), TrainingModeWriteSchema))
    })
  )
});
export type DatasetCollectionTrainingStatusDTO = z.infer<
  typeof DatasetCollectionTrainingStatusReadSchema
>;

/** 训练准入与重建标记窄 Read Schema。 */
export const DatasetCollectionTrainingAdmissionReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  name: true,
  fileId: true,
  training: true
});
export type DatasetCollectionTrainingAdmissionDTO = z.infer<
  typeof DatasetCollectionTrainingAdmissionReadSchema
>;

/** 集合准入前观察到的暂停身份；普通追加仅在核额前观察到同一暂停且写入时仍匹配时恢复。 */
export type DatasetCollectionTrainingPauseIdentity = {
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt?: Date;
};

/** 文档训练对账初始读取窄 Read Schema。 */
export const DatasetCollectionReconcileReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  training: true
});
export type DatasetCollectionReconcileDTO = z.infer<typeof DatasetCollectionReconcileReadSchema>;

/** 文档训练对账加锁窄 Read Schema。 */
export const DatasetCollectionReconcileLockReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  training: true
});
export type DatasetCollectionReconcileLockDTO = z.infer<
  typeof DatasetCollectionReconcileLockReadSchema
>;

/** 文档训练重试加锁窄 Read Schema。 */
export const DatasetCollectionRetryLockReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  training: true,
  autoIndexes: true
});
export type DatasetCollectionRetryLockDTO = z.infer<typeof DatasetCollectionRetryLockReadSchema>;

/** 解析工作项定位窄 Read Schema。 */
export const DatasetCollectionParseTaskReadSchema = DatasetCollectionReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true
});
export type DatasetCollectionParseTaskDTO = z.infer<typeof DatasetCollectionParseTaskReadSchema>;

/** 暂停训练恢复游标读取窄 Read Schema。 */
export const DatasetCollectionPausedTrainingItemReadSchema = z.object({
  _id: EntityIdSchema,
  datasetId: EntityIdSchema,
  training: optionalNullToUndefined(
    z.object({
      status: DatasetCollectionTrainingStatusReadFallbackSchema,
      pausedAt: optionalNullToUndefined(PersistedDateSchema)
    })
  )
});
export type DatasetCollectionPausedTrainingItemDTO = z.infer<
  typeof DatasetCollectionPausedTrainingItemReadSchema
>;

/* ============ DB-Agnostic Write Schemas & Query Filter Types ============ */

export type DatasetCollectionMetadataValue =
  | string
  | number
  | boolean
  | null
  | DatasetCollectionMetadataValue[]
  | { [key: string]: DatasetCollectionMetadataValue };

const FORBIDDEN_METADATA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const METADATA_OBJECT_MESSAGE =
  'metadata 必须为仅含 JSON 值的普通对象，且不能包含 __proto__ / constructor / prototype 键';

/** 显式扫描自有键：Zod v4 的 z.record 可能静默忽略 JSON 解析产生的自有 __proto__ 属性。 */
const isSafeMetadataObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.getOwnPropertyNames(value).every((key) => !FORBIDDEN_METADATA_KEYS.has(key));
};

const DatasetCollectionMetadataValueSchema: z.ZodType<DatasetCollectionMetadataValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(DatasetCollectionMetadataValueSchema),
    DatasetCollectionMetadataObjectSchema
  ])
);

const DatasetCollectionMetadataObjectSchema: z.ZodType<
  Record<string, DatasetCollectionMetadataValue>,
  unknown
> = z
  .custom<Record<string, unknown>>(isSafeMetadataObject, { message: METADATA_OBJECT_MESSAGE })
  .pipe(z.record(z.string(), DatasetCollectionMetadataValueSchema));

/** metadata 顶层补丁：有定义的值写入/覆盖（含 null），顶层 undefined 删除对应键；嵌套值不允许 undefined。 */
export const DatasetCollectionMetadataPatchSchema = z
  .custom<Record<string, unknown>>(isSafeMetadataObject, { message: METADATA_OBJECT_MESSAGE })
  .pipe(z.record(z.string(), DatasetCollectionMetadataValueSchema.optional()));
export type DatasetCollectionMetadataPatch = z.infer<typeof DatasetCollectionMetadataPatchSchema>;

/** 新建集合写契约（强制携带 `nameSortKey`，确保写入期排序索引零漂移）。 */
export const CreateDatasetCollectionWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  parentId: EntityIdStringSchema.nullable().optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  type: DatasetCollectionTypeWriteSchema,
  name: z.string(),
  nameSortKey: z.string().min(1),
  tags: z.array(DatasetCollectionStoredTagSchema).optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional(),
  fileId: z.string().optional(),
  chunkImagePrefixId: z.string().optional(),
  rawLink: z.string().optional(),
  apiFileId: z.string().optional(),
  externalFileId: z.string().optional(),
  externalFileUrl: z.string().optional(),
  rawTextLength: z.number().optional(),
  hashRawText: z.string().optional(),
  parseIncomplete: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  forbid: z.boolean().optional(),
  inheritPermission: z.boolean().optional(),
  customPdfParse: z.boolean().optional(),
  apiFileParentId: z.string().optional(),
  syncChildren: z.boolean().optional(),
  training: DatasetCollectionTrainingWriteSchema.optional(),
  trainingType: strictEnum(DatasetCollectionDataProcessModeEnum, {
    reason: '写入集合训练类型必须为合法枚举值'
  }).optional(),
  chunkTriggerType: strictEnum(ChunkTriggerConfigTypeEnum, {
    reason: '写入分块触发类型必须为合法枚举值'
  }).optional(),
  chunkTriggerMinSize: z.number().optional(),
  dataEnhanceCollectionName: z.boolean().optional(),
  imageIndex: z.boolean().optional(),
  autoIndexes: z.boolean().optional(),
  indexPrefixTitle: z.boolean().optional(),
  chunkSettingMode: strictEnum(ChunkSettingModeEnum, {
    reason: '写入分块配置模式必须为合法枚举值'
  }).optional(),
  chunkSplitMode: strictEnum(DataChunkSplitModeEnum, {
    reason: '写入分块拆分模式必须为合法枚举值'
  }).optional(),
  paragraphChunkAIMode: strictEnum(ParagraphChunkAIModeEnum, {
    reason: '写入段落分块 AI 模式必须为合法枚举值'
  }).optional(),
  paragraphChunkDeep: z.number().optional(),
  paragraphChunkMinSize: z.number().optional(),
  chunkSize: z.number().optional(),
  chunkSplitter: z.string().optional(),
  indexSize: z.number().optional(),
  qaPrompt: z.string().optional()
});
export type CreateDatasetCollectionWriteInput = z.input<typeof CreateDatasetCollectionWriteSchema>;

/**
 * 集合元数据局部更新参数（改名时强制同步传入 `nameSortKey`）。
 * 按 `id` 局部更新未软删记录；`metadata` 按顶层浅合并，缺失或 null metadata 视为空对象。
 * 非法 `id` 为 no-op；metadata 补丁不合法抛 Zod 错误且不写；同批字段与 metadata 补丁原子生效。
 */
export type UpdateDatasetCollectionMetadataInput = {
  id: string;
  /** @ob-pending [updateMetadataById.metadata] 支持集合元数据浅合并和删键，成对回填或清除文件时间与来源 */
  metadata?: DatasetCollectionMetadataPatch;
  updateTime?: Date;
  tags?: DatasetCollectionStoredTag[];
  forbid?: boolean;
  syncChildren?: boolean;
  createTime?: Date;
} & ({ name?: undefined; nameSortKey?: undefined } | { name: string; nameSortKey: string });

/** 批量改名项（强制携带 `nameSortKey`）。 */
export type BulkRenameDatasetCollectionRepoItem = {
  collectionId: string;
  apiFileId?: string;
  name: string;
  nameSortKey: string;
};

/** 批量校正父级项。 */
export type BulkUpdateDatasetCollectionParentItem = {
  id: string;
  parentId: string | null;
  apiFileParentId: string | null;
};

/** 历史 API 目录身份转换项。 */
export type LegacyApiFileFolderMigrationRepoItem = {
  collectionId: string;
  sourceId: string;
  directoryId: string;
  oldParentId: string | null;
  inheritPermission?: boolean;
};

/** 列表查询父级范围（数据库无关）。 */
export type DatasetCollectionListParentScope =
  | { kind: 'root' }
  | { kind: 'parent'; parentId: string }
  | { kind: 'parents'; parentIds: readonly string[] };

/** 列表与计数共享的数据库无关筛选条件。 */
export type DatasetCollectionListFilter = {
  teamId: string;
  datasetId: string;
  selectFolder?: boolean;
  parentScope?: DatasetCollectionListParentScope;
  nameContains?: string;
  tagFilters?: readonly CollectionTagFilterItem[];
  allowedCollectionIds?: readonly string[];
};

export type DatasetCollectionListSortBy = 'name' | 'createTime' | 'updateTime';
export type DatasetCollectionListSortOrder = 'asc' | 'desc';

/** 检索 Key-Value 标签预筛下推原语（数据库无关）。 */
export type DatasetCollectionTagLeafPrefilter =
  | { kind: 'arrayAll'; tagId: string; values: readonly string[] }
  | {
      kind: 'numericOrString';
      tagId: string;
      op: 'eq' | 'gt' | 'gte' | 'lt' | 'lte';
      value: number;
    }
  | { kind: 'hasTag'; tagId: string };

export type DatasetCollectionTagPrefilterClause =
  | DatasetCollectionTagLeafPrefilter
  | { kind: 'orGroup'; branches: readonly DatasetCollectionTagLeafPrefilter[] };

/** 训练轮次批量重建写操作（数据库无关）。 */
export type DatasetCollectionRebuildTrainingOp =
  | {
      collectionId: string;
      kind: 'bump';
      resumePaused: boolean;
    }
  | {
      collectionId: string;
      kind: 'startNewRound';
      usageId: string;
      nextRevision: number;
    };

/**
 * DatasetCollection 领域仓储公开契约（100% 数据库无关，屏蔽底层驱动类型与操作符）。
 */
export type DatasetCollectionRepository = {
  /* ---- 基础读取与增删 ---- */
  findById: (
    params: {
      id: string;
      teamId?: string;
      datasetId?: string;
      excludeTraining?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetCollectionDTO | null>;
  findByIds: (
    params: {
      ids: readonly string[];
      teamId?: string;
      datasetId?: string;
    } & DbReadOptions
  ) => Promise<DatasetCollectionDTO[]>;
  findIdByExternalFileId: (
    params: { datasetId: string; externalFileId: string } & DbReadOptions
  ) => Promise<string | null>;
  findIdByApiFileId: (
    params: { teamId: string; datasetId: string; apiFileId: string } & DbReadOptions
  ) => Promise<string | null>;
  /** 物理存在性检查供孤儿回收使用，包含正在清理的集合。业务读取使用 findById。 */
  existsById: (params: { id: string } & DbReadOptions) => Promise<boolean>;
  findNameById: (params: { id: string } & DbReadOptions) => Promise<string | null>;
  findDatasetIdById: (
    params: { teamId: string; collectionId: string } & DbReadOptions
  ) => Promise<string | undefined>;
  findExistingIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;
  findPermissionSourcesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionSourceDTO[]>;
  createMany: (
    params: { items: readonly CreateDatasetCollectionWriteInput[] } & DbWriteOptions
  ) => Promise<DatasetCollectionDTO[]>;
  touchForDataInsert: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /**
   * 重建时从主库分批读取未软删集合及临时原文引用，和标记操作共用认领事务。
   * 非法 ID 或损坏的回收字段抛错，未命中不产出批次。
   */
  iterateActiveDeletionBatches: (
    params: { teamId: string; datasetId: string } & DbWriteOptions
  ) => AsyncGenerator<DatasetCollectionParseRawTextKeyDTO[]>;
  /**
   * 仅标记本团队、本库未软删的集合，返回本次标记数。
   * 团队或库 ID 非法时抛错。忽略非法或重复集合 ID，空列表或未命中返回 0。
   */
  markForDeletion: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
  iterateDeletionDatasets: () => AsyncGenerator<{ _id: string; teamId: string }>;
  listPendingDeletion: (
    params: {
      teamId: string;
      datasetId: string;
      excludedCollectionIds: readonly string[];
    } & DbReadOptions
  ) => Promise<
    (
      | (DatasetCollectionCleanupTargetDTO & DatasetCollectionIdTypeDTO)
      | { invalidCollectionId: string }
    )[]
  >;
  listDeletingIds: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<string[]>;
  deleteByIds: (
    params: {
      collectionIds: readonly string[];
      teamId?: string;
    } & DbWriteOptions &
      (
        | { markedOnly?: boolean; includeDeleting?: never }
        | { markedOnly?: never; includeDeleting: true }
      )
  ) => Promise<number>;

  /* ---- 目录树、路径、权限与所有权 ---- */
  findParentLinkById: (
    params: { teamId: string; datasetId: string; id: string } & DbReadOptions
  ) => Promise<DatasetCollectionParentLinkDTO | null>;
  listIdAndTypeByParents: (
    params: { teamId: string; datasetId: string; parentIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionIdTypeDTO[]>;
  listIdAndParentByIds: (
    params: { teamId: string; datasetId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionIdParentDTO[]>;
  listFolderLinksByDataset: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionIdParentDTO[]>;
  findPathNodeById: (
    params: {
      teamId: string;
      datasetId: string;
      id: string;
      folderOnly?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetCollectionPathNodeDTO | null>;
  findSubtreeNodeById: <TView extends DatasetCollectionSubtreeNodeView>(
    params: { id: string; teamId?: string; view: TView } & DbReadOptions
  ) => Promise<DatasetCollectionSubtreeNodeViewMap[TView] | null>;
  listSubtreeNodesByParent: <TView extends DatasetCollectionSubtreeNodeView>(
    params: {
      teamId: string;
      datasetId: string;
      parentId: string;
      view: TView;
    } & DbReadOptions
  ) => Promise<DatasetCollectionSubtreeNodeViewMap[TView][]>;
  findDirectChildren: (
    params: { teamId: string; datasetId?: string; parentIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionTreeNodeDTO[]>;
  listTreeNodesByIds: (
    params: { teamId: string; datasetId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionTreeNodeDTO[]>;
  listMoveSourceStatesByIds: (
    params: { teamId: string; datasetId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionMoveSourceStateDTO[]>;
  listRootInheritingForPermissionSync: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionRootPermissionNodeDTO[]>;
  listPermissionItems: (
    params: {
      teamId: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      excludeFolder?: boolean;
    } & DbReadOptions
  ) => Promise<{ items: DatasetCollectionPermissionItemDTO[]; skippedCount: number }>;
  listPermissionItemsByIds: (
    params: { teamId: string; datasetId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionItemDTO[]>;
  setInheritPermission: (
    params: { id: string; teamId: string; inheritPermission: boolean } & DbWriteOptions
  ) => Promise<void>;
  setParentAndInheritPermission: (
    params: { id: string; parentId: string | null; inheritPermission: boolean } & DbWriteOptions
  ) => Promise<void>;
  resetInheritPermissionByDataset: (
    params: {
      teamId: string;
      datasetId: string;
      ids?: readonly string[];
      onlyInheriting?: boolean;
    } & DbWriteOptions
  ) => Promise<void>;
  markIndependent: (
    params: { teamId: string; datasetId: string; collectionIds: readonly string[] } & DbWriteOptions
  ) => Promise<void>;
  countByDataset: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<number>;
  listIdsByDatasets: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;
  listIdAndDatasetByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<DatasetCollectionIdDatasetDTO[]>;
  /**
   * 按团队分片查询未软删集合，忽略非法、重复和不存在的 ID。校验事务后，空输入或无效团队返回 []。
   * 默认只返回 _id、datasetId。Mongo 交接可用 includeOwner 加查必需的 tmbId，
   * onRowError 为 strict 时投影字段损坏即抛错，默认跳过坏行。
   */
  listIdAndDatasetByIds: (
    params: {
      teamId: string;
      collectionIds: readonly string[];
      includeOwner?: boolean;
      onRowError?: 'strict' | 'skip';
    } & DbReadOptions
  ) => Promise<(DatasetCollectionIdDatasetDTO & { tmbId?: string })[]>;
  listOwnedIdAndDatasetPage: (
    params: {
      teamId: string;
      tmbId: string;
      afterId?: string;
      limit: number;
      onRowError?: 'strict' | 'skip';
    } & DbReadOptions
  ) => Promise<{
    items: DatasetCollectionIdDatasetDTO[];
    nextCursor?: string;
  }>;
  /** Mongo 异步离职交接专用：窄投影 `_id` 存在性探测，避免缺失 `datasetId` 等坏行被过滤导致漏建任务。 */
  existsOwnedByMember?: (
    params: { teamId: string; tmbId: string } & DbReadOptions
  ) => Promise<boolean>;
  transferOwnerById: (
    params: {
      id: string;
      teamId?: string;
      fromTmbId?: string;
      toTmbId: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  transferOwnerByIds: (
    params: {
      teamId: string;
      collectionIds: readonly string[];
      fromTmbId: string;
      toTmbId: string;
    } & DbWriteOptions
  ) => Promise<void>;
  transferOwnerByDatasets: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      fromTmbId: string;
      toTmbId: string;
    } & DbWriteOptions
  ) => Promise<void>;

  /* ---- 元数据更新、改名、层级与图片前缀 ---- */
  /** 局部更新集合字段及 metadata JSON；按 id 只匹配未软删记录，非法 id 为 no-op，非法 metadata 补丁抛 Zod 错误且不写。 */
  updateMetadataById: (
    params: UpdateDatasetCollectionMetadataInput & DbWriteOptions
  ) => Promise<void>;
  bulkRename: (
    params: {
      teamId: string;
      datasetId: string;
      items: readonly BulkRenameDatasetCollectionRepoItem[];
    } & DbWriteOptions
  ) => Promise<{ modifiedCount: number }>;
  bulkUpdateParents: (
    params: {
      teamId: string;
      updates: readonly BulkUpdateDatasetCollectionParentItem[];
    } & DbWriteOptions
  ) => Promise<{ successIds: string[]; failedIds: string[]; matchedCount: number }>;
  setForbidByIds: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
      forbid: boolean;
    } & DbWriteOptions
  ) => Promise<void>;
  setSyncChildrenByIds: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
      syncChildren: boolean;
    } & DbWriteOptions
  ) => Promise<void>;
  /** 首批内撤销活跃文档的旧执行权，跳过软删。空列表不写入，非空时非法 ID 抛错。 */
  prepareRebuildCollections: (
    params: {
      teamId: string;
      datasetId: string;
      ids: readonly string[];
      disableImageIndex: boolean;
    } & DbWriteOptions
  ) => Promise<void>;
  ensureChunkImagePrefixId: (
    params: { teamId: string; datasetId: string; collectionId: string } & DbWriteOptions
  ) => Promise<string | null>;
  hasChunkImagePrefixId: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      chunkImagePrefixId: string;
    } & DbReadOptions
  ) => Promise<boolean>;
  listParseRawTextKeysByIds: (
    params: { teamId: string; collectionIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionParseRawTextKeyDTO[]>;
  listDatasetDeletionBatch: (
    params: { teamId: string; datasetId: string } & DbWriteOptions
  ) => Promise<DatasetCollectionCleanupTargetDTO[]>;

  /* ---- API 知识库同步与历史 SYSTEM_ROOT 清理 ---- */
  /** 返回指定知识库下未软删除的集合完整记录；非法 ID 或空 `types` 返回空数组。 */
  listByDataset: (
    params: {
      teamId: string;
      datasetId: string;
      types?: readonly DatasetCollectionTypeEnum[];
    } & DbReadOptions
  ) => Promise<DatasetCollectionDTO[]>;
  listSyncPlanSnapshotsByDataset: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionSyncPlanSnapshotDTO[]>;
  listSyncDeleteSnapshotsByDataset: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionSyncDeleteSnapshotDTO[]>;
  listApiFileIdsByDataset: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<string[]>;
  listApiCollectionsForImport: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionApiImportRowDTO[]>;
  listApiCollectionsForSyncState: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionApiSyncStateRowDTO[]>;
  listPermissionSyncTargets: (
    params: {
      teamId: string;
      datasetId: string;
      ids?: readonly string[];
      parentIds?: readonly string[];
      onlyWithApiFileId?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionSyncRowDTO[]>;
  listSyncChildrenFlagsByIds: (
    params: { teamId: string; datasetId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionSyncChildrenFlagDTO[]>;
  findIdAndParentByApiFileIdOrSource: (
    params: { teamId: string; datasetId: string; apiFileIds: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionIdParentDTO[]>;
  findExistingIdsByApiFileIds: (
    params: { teamId: string; datasetId: string; apiFileIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;
  applyLegacyApiFileFolderMigrations: (
    params: {
      teamId: string;
      datasetId: string;
      migrations: readonly LegacyApiFileFolderMigrationRepoItem[];
    } & DbWriteOptions
  ) => Promise<{ matchedCount: number }>;
  reEnableSyncFolders: (
    params: { teamId: string; datasetId: string; folderIds: readonly string[] } & DbWriteOptions
  ) => Promise<void>;
  reEnableAllPausedApiFolders: (
    params: { teamId: string; datasetId: string } & DbWriteOptions
  ) => Promise<void>;

  /* ---- 检索、列表、归档、审计与标签 ---- */
  findNonFolderIdsByDatasetIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;
  countNonFolderByDatasetIds: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<Map<string, number>>;
  findRecallSourcesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionRecallSourceDTO[]>;
  listForbidIdsByDatasets: (
    params: { teamId: string; datasetIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;
  listIdsAndTypesByDatasetsAndIds: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      ids: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetCollectionIdTypeDTO[]>;
  listIdsByDatasetsAndParents: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      parentIds: readonly string[];
    } & DbReadOptions
  ) => Promise<string[]>;
  listIdsByDatasetsAndCreateTime: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      createTimeGte?: Date;
      createTimeLte?: Date;
    } & DbReadOptions
  ) => Promise<string[]>;
  listTagPrefilterCandidates: (
    params: {
      teamId: string;
      datasetId: string;
      requiredAllTagIds?: readonly string[];
      anyTagIds?: readonly string[];
      andValueFilters?: readonly DatasetCollectionTagPrefilterClause[];
    } & DbReadOptions
  ) => Promise<DatasetCollectionTagCandidateDTO[]>;
  aggregateUsedTagValues: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<Array<{ tagId: string; values: unknown[] }>>;
  listPermissionCandidates: (
    params: { filter: DatasetCollectionListFilter } & DbReadOptions
  ) => Promise<DatasetCollectionPermissionItemDTO[]>;
  listPage: (
    params: {
      filter: DatasetCollectionListFilter;
      sortBy: DatasetCollectionListSortBy;
      sortOrder: DatasetCollectionListSortOrder;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<DatasetCollectionListItemDTO[]>;
  countByListFilter: (
    params: { filter: DatasetCollectionListFilter } & DbReadOptions
  ) => Promise<number>;
  findArchiveItemsByIds: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetCollectionArchiveItemDTO[]>;
  iterateArchiveItemsByParentIds: (
    params: {
      teamId: string;
      datasetId: string;
      parentIds: readonly string[];
      batchSize?: number;
    } & DbReadOptions
  ) => AsyncGenerator<DatasetCollectionArchiveItemDTO>;
  listAuditDisplaysByIds: (
    params: { teamId: string; ids: readonly string[]; datasetId?: string } & DbReadOptions
  ) => Promise<DatasetCollectionAuditDisplayDTO[]>;
  listTagSnapshotsByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<DatasetCollectionTagSnapshotDTO[]>;
  listByTagOptionValues: (
    params: {
      teamId: string;
      datasetId: string;
      tagId: string;
      optionValues: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetCollectionTagCandidateDTO[]>;
  pullTagsByTagIds: (
    params: { teamId: string; datasetId: string; tagIds: readonly string[] } & DbWriteOptions
  ) => Promise<void>;
  setTagsById: (
    params: {
      id: string;
      teamId: string;
      tags: readonly DatasetCollectionStoredTag[];
    } & DbWriteOptions
  ) => Promise<void>;
  bulkSetTags: (
    params: {
      teamId: string;
      updates: readonly { id: string; tags: readonly DatasetCollectionStoredTag[] }[];
    } & DbWriteOptions
  ) => Promise<void>;

  /* ---- 文档训练状态机与对账 ---- */
  findTrainingStatusById: (
    params: {
      id: string;
      teamId: string;
      datasetId: string;
      includeRunning?: boolean;
    } & DbReadOptions
  ) => Promise<DatasetCollectionTrainingStatusDTO | null>;
  findTrainingAdmissionById: (
    params: { id: string; teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<DatasetCollectionTrainingAdmissionDTO | null>;
  /** 批次事务内按 ID 升序读取活跃文档。仅跨批文档包含游标，非法 ID 或坏行抛错。 */
  listRebuildCollections: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId?: string;
      inclusive: boolean;
      limit: number;
    } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetCollectionTrainingAdmissionDTO[]>;
  findActiveTrainingForReconcile: (
    params: { collectionId: string } & DbReadOptions
  ) => Promise<DatasetCollectionReconcileDTO | null>;
  lockActiveTrainingForReconcile: (
    params: { collectionId: string } & DbWriteOptions
  ) => Promise<DatasetCollectionReconcileLockDTO | null>;
  findActiveTrainingParseState: (
    params: { collectionId: string; runId: string } & DbReadOptions
  ) => Promise<
    | ({
        active: boolean;
        parseRunId?: string;
        stagedCount?: number;
        nextPromoteSeq?: number;
        pendingHashRawText?: string;
      } & DatasetCollectionParsePayload)
    | null
  >;
  claimTrainingRun: (
    params: { collectionId: string; runId: string } & DbWriteOptions
  ) => Promise<DatasetCollectionDTO | null>;
  lockTrainingRun: (
    params: {
      collectionId: string;
      runId: string;
      teamId?: string;
      datasetId?: string;
      usageId?: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  existsOwnedTrainingRun: (
    params: {
      collectionId: string;
      runId: string;
      teamId?: string;
      datasetId?: string;
      usageId?: string;
    } & DbReadOptions
  ) => Promise<boolean>;
  markTrainingItemRunning: (
    params: {
      collectionId: string;
      runId: string;
      itemId: string;
      stage: TrainingModeEnum;
    } & DbWriteOptions
  ) => Promise<boolean>;
  clearTrainingProgress: (
    params: { collectionId: string; runId: string; itemId?: string } & DbWriteOptions
  ) => Promise<void>;
  failTrainingParse: (
    params: {
      collectionId: string;
      runId: string;
      errorMsg: string;
      /** 仅在已提交批次（清旧/转正）发生确定性完整性失败时显式传入，匹配同一 parseRunId 落到 error 终态并保留 parseRunId 标记。 */
      expectedParseRunId?: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 提交解析暂存批次；若传入 `update.name`，必须同步传入 `update.nameSortKey` 以保持名称排序键一致。 */
  commitTrainingParseStaging: (
    params: {
      collectionId: string;
      runId: string;
      parseRunId: string;
      stagedCount: number;
      retrainSettings?: DatasetCollectionParsePayload['retrainSettings'];
      update?: (
        | { name?: undefined; nameSortKey?: undefined }
        | { name: string; nameSortKey: string }
      ) & {
        rawTextLength?: number;
        hashRawText?: string;
        updateTime?: Date;
      };
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 在清旧阶段首次改动正式表时清除旧版已落地哈希并标记残缺态，避免后续取消或重同步将残缺集合误判为完整版本。 */
  markTrainingParseFormalMutated: (
    params: {
      collectionId: string;
      runId: string;
      parseRunId: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 在同步原地更新清空旧分块与旧向量后关闭 `clearBeforePromote` 标记（0 分块时一并关闭 `training.parse` 并发布已落地哈希）。 */
  finishTrainingParseClearing: (
    params: {
      collectionId: string;
      runId: string;
      parseRunId: string;
      completeParse?: boolean;
      hashRawText?: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 在每页转正事务内原子推进已连续搬运序号，防止缺页或并发乱序推进。 */
  advanceTrainingParsePromotion: (
    params: {
      collectionId: string;
      runId: string;
      parseRunId: string;
      expectedNextSeq: number;
      nextSeq: number;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 检查指定解析批次是否已提交或仍被活跃执行权持有，供孤儿暂存回收保护已提交与在途写入数据。 */
  isTrainingParseRunProtected: (
    params: {
      collectionId: string;
      parseRunId: string;
      trainingRunId?: string;
    } & DbReadOptions
  ) => Promise<boolean>;
  /** 完结解析批次；若传入 `update.name`，必须同步传入 `update.nameSortKey` 以保持名称排序键一致。 */
  completeTrainingParse: (
    params: {
      collectionId: string;
      runId: string;
      expectedParseRunId?: string;
      update?: (
        | { name?: undefined; nameSortKey?: undefined }
        | { name: string; nameSortKey: string }
      ) & {
        rawTextLength?: number;
        hashRawText?: string;
        updateTime?: Date;
      };
    } & DbWriteOptions
  ) => Promise<boolean>;
  existsTrainingParseInDataset: (
    params: { teamId: string; datasetId: string; activeOnly?: boolean } & DbReadOptions
  ) => Promise<boolean>;
  findTrainingParseTaskById: (
    params: {
      id: string;
      scope?: { teamId: string; datasetId: string; collectionId: string };
    } & DbReadOptions
  ) => Promise<DatasetCollectionParseTaskDTO | null>;
  listActiveTrainingIdsByDataset: (
    params: { teamId: string; datasetId: string } & DbReadOptions
  ) => Promise<string[]>;
  iterateActiveTrainingIds: (
    params?: {
      teamId?: string;
      datasetId?: string;
      collectionIds?: readonly string[];
    } & DbReadOptions
  ) => AsyncGenerator<string>;
  bumpOrInitializeTraining: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      mode:
        | {
            kind: 'bump';
            resume?: boolean;
            activateParse?: boolean;
            parsePayload?: DatasetCollectionParsePayload;
          }
        | {
            kind: 'initialize';
            usageId: string;
            activateParse?: boolean;
            parsePayload?: DatasetCollectionParsePayload;
          };
    } & DbWriteOptions
  ) => Promise<boolean>;
  /**
   * 写分块事务内互斥守卫（供手工分块新增/编辑/删除与自定义索引增改删共用）：
   * 在集合文档上原子获取写锁并拒绝处于同步原地替换待清空窗口（`clearBeforePromote: true`）的集合，返回 `false`。
   */
  lockForChunkWrite: (
    params: { teamId: string; datasetId: string; collectionId: string } & DbWriteOptions
  ) => Promise<boolean>;
  bulkUpdateTrainingForRebuild: (
    params: {
      teamId: string;
      datasetId: string;
      operations: readonly DatasetCollectionRebuildTrainingOp[];
    } & DbWriteOptions
  ) => Promise<void>;
  touchTrainingRound: (
    params: { teamId: string; datasetId: string; collectionId: string } & DbWriteOptions
  ) => Promise<boolean>;
  unsetTrainingIfNoParse: (
    params: { teamId: string; datasetId: string; collectionId: string } & DbWriteOptions
  ) => Promise<boolean>;
  revokeActiveTrainingByDatasets: (
    params: { teamId: string; datasetIds?: readonly string[] } & DbWriteOptions
  ) => Promise<void>;
  pauseOwnedTrainingRun: (
    params: {
      teamId: string;
      collectionId: string;
      runId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;
  pauseTeamActiveParseTrainingRuns: (
    params: {
      teamId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<number>;
  listActiveTeamTrainingPage: (
    params: { teamId: string; afterId?: string; limit: number } & DbReadOptions
  ) => Promise<{ items: Array<{ collectionId: string; datasetId: string }>; nextCursor?: string }>;
  pauseTeamTrainingCollections: (
    params: {
      teamId: string;
      collectionIds: readonly string[];
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<number>;
  distinctPausedTrainingStatuses: (
    params: {
      teamId: string;
      datasetId?: string;
      collectionId?: string;
      collectionIds?: readonly string[];
      statuses: readonly DatasetCollectionTrainingPausedStatus[];
    } & DbReadOptions
  ) => Promise<DatasetCollectionTrainingPausedStatus[]>;
  iteratePausedTrainingForResume: (
    params: {
      teamId: string;
      datasetId?: string;
      collectionId?: string;
      collectionIds?: readonly string[];
      statuses: readonly DatasetCollectionTrainingPausedStatus[];
    } & DbReadOptions
  ) => AsyncGenerator<DatasetCollectionPausedTrainingItemDTO>;
  resumePausedTrainingCas: (
    params: {
      teamId: string;
      datasetId?: string;
      collectionId?: string;
      collectionIds?: readonly string[];
      id: string;
      expectedStatus?: DatasetCollectionTrainingPausedStatus;
      expectedPausedAt?: Date;
    } & DbWriteOptions
  ) => Promise<{ parseActive: boolean } | null>;
  distinctTeamIdsWithPausedTraining: (
    params: { statuses: readonly DatasetCollectionTrainingPausedStatus[] } & DbReadOptions
  ) => Promise<string[]>;
  lockTrainingForRetry: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      allowPaused: boolean;
    } & DbWriteOptions
  ) => Promise<DatasetCollectionRetryLockDTO | null>;
  retryTrainingParse: (
    params: { teamId: string; datasetId: string; collectionId: string } & DbWriteOptions
  ) => Promise<void>;
  cancelTrainingTask: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      cancelParse: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;
};
