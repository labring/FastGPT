import z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DATASET_DATA_STORED_INDEX_STATUS_VALUES,
  type DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  DatasetDataIndexTypeDefaultReadSchema,
  DatasetDataStoredIndexStatusReadSchema
} from '@fastgpt/global/core/dataset/type';
import {
  DatasetDataSystemPageRangeSchema,
  TolerantSystemPageRangeReadSchema
} from '@fastgpt/global/core/dataset/pageRange';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

const PlainRecordSchema = z.custom<Record<string, unknown>>(isPlainRecord, {
  message: 'Expected a plain object'
});

const StringRecordSchema = z.record(z.string(), z.string());

/** 公开阶段名和首次训练的 data 阶段同值，保持集合进度 DTO 的阶段枚举。 */
export const documentIndexTrainingModes = [
  TrainingModeEnum.imageParse,
  TrainingModeEnum.image,
  TrainingModeEnum.auto,
  TrainingModeEnum.index
] as const;

export const DatasetDataIndexTypeWriteSchema = strictEnum(DatasetDataIndexTypeEnum, {
  reason: '数据索引类型决定系统索引自动重建与自定义索引保留策略，写路径禁止静默降级'
});

export const DatasetDataStoredIndexStatusWriteSchema = strictEnum(
  DATASET_DATA_STORED_INDEX_STATUS_VALUES,
  {
    reason: '持久化索引状态用于写入校验与训练阶段流转，写路径禁止静默降级'
  }
);

export const DatasetDataIndexItemReadSchema = z.object({
  type: DatasetDataIndexTypeDefaultReadSchema,
  dataId: z.string(),
  text: z.string()
});
export type DatasetDataIndexItemDTO = z.infer<typeof DatasetDataIndexItemReadSchema>;

const parseTolerantPersistedDate = (value: unknown): Date | undefined => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
};

const OptionalTolerantPersistedDateSchema = z.preprocess(
  parseTolerantPersistedDate,
  PersistedDateSchema.optional()
);

/**
 * 保留显式 `null` 与字段缺失 `undefined` 的区分：
 * 普通写入 CAS 需对齐非 lean Mongoose（显式 `null` 保留、缺失水合为当前 Date），
 * 重建快照 CAS 则将缺失与 `null` 均传 `null` 对齐 `.lean()` 基线。
 */
const NullableOptionalTolerantPersistedDateSchema = z.preprocess(
  (value) => (value === null ? null : parseTolerantPersistedDate(value)),
  PersistedDateSchema.nullable().optional()
);

const TolerantPersistedDateWithFallbackSchema = OptionalTolerantPersistedDateSchema.transform(
  (val) => val ?? new Date(0)
);

const parseTolerantRecordArray = <TSchema extends z.ZodTypeAny>(
  val: unknown,
  itemSchema: TSchema
): z.output<TSchema>[] | undefined => {
  if (!Array.isArray(val)) return undefined;
  return val.flatMap((item) => {
    if (!isPlainRecord(item)) return [];
    const parsed = itemSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
};

const TolerantIndexesReadSchema = z
  .unknown()
  .optional()
  .transform((val) => parseTolerantRecordArray(val, DatasetDataIndexItemReadSchema) ?? []);

export const TolerantImageDescMapReadSchema = z
  .unknown()
  .optional()
  .transform((val) => {
    if (!isPlainRecord(val)) return undefined;
    const entries = Object.entries(val).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    );
    return Object.fromEntries(entries);
  });

// 使用 z.record().optional().catch(undefined) 而非 isPlainRecord，确保顶层 BSON Date / ObjectId
// 这类非普通对象也与上层 OpenAPI z.record 响应契约一致地归一化为 undefined，同时保留普通对象内嵌日期。
export const TolerantMetadataReadSchema = z
  .record(z.string(), z.unknown())
  .optional()
  .catch(undefined);

export const DatasetDataDraftIndexReadSchema = z.object({
  type: DatasetDataIndexTypeDefaultReadSchema,
  text: z.string()
});
export type DatasetDataDraftIndexDTO = z.infer<typeof DatasetDataDraftIndexReadSchema>;

export const TolerantDraftIndexesReadSchema = z
  .unknown()
  .optional()
  .transform((val) => parseTolerantRecordArray(val, DatasetDataDraftIndexReadSchema));

const DatasetDataHistoryBaseReadSchema = z.object({
  q: nullishToDefault(z.string(), ''),
  a: optionalNullToUndefined(z.string()),
  updateTime: TolerantPersistedDateWithFallbackSchema
});

export const DatasetDataHistoryReadSchema = DatasetDataHistoryBaseReadSchema.transform((row) => ({
  q: row.q,
  updateTime: row.updateTime,
  ...omitUndefinedFields({
    a: row.a
  })
}));
export type DatasetDataHistoryDTO = z.infer<typeof DatasetDataHistoryReadSchema>;

const TolerantHistoryReadSchema = z
  .unknown()
  .optional()
  .transform((val) => parseTolerantRecordArray(val, DatasetDataHistoryReadSchema));

const DatasetDataBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  datasetId: EntityIdSchema,
  collectionId: EntityIdSchema,
  q: nullishToDefault(z.string(), ''),
  a: optionalNullToUndefined(z.string()),
  imageId: optionalNullToUndefined(z.string()),
  imageDescMap: TolerantImageDescMapReadSchema,
  metadata: TolerantMetadataReadSchema,
  systemPageRange: TolerantSystemPageRangeReadSchema,
  history: TolerantHistoryReadSchema,
  indexes: TolerantIndexesReadSchema,
  draftIndexes: TolerantDraftIndexesReadSchema,
  createTime: OptionalTolerantPersistedDateSchema,
  updateTime: NullableOptionalTolerantPersistedDateSchema,
  chunkIndex: nullishToDefault(z.number(), 0),
  indexStatus: DatasetDataStoredIndexStatusReadSchema,
  indexError: optionalNullToUndefined(z.boolean()),
  indexErrorMsg: optionalNullToUndefined(z.string()),
  trainingIndexSize: optionalNullToUndefined(z.number()),
  synonymVersion: optionalNullToUndefined(z.number()),
  synonymRebuildingVersion: optionalNullToUndefined(z.number())
});

export const DatasetDataReadSchema = DatasetDataBaseReadSchema.transform((row) => ({
  _id: row._id,
  teamId: row.teamId,
  tmbId: row.tmbId,
  datasetId: row.datasetId,
  collectionId: row.collectionId,
  q: row.q,
  indexes: row.indexes,
  chunkIndex: row.chunkIndex,
  ...omitUndefinedFields({
    a: row.a,
    imageId: row.imageId,
    imageDescMap: row.imageDescMap,
    metadata: row.metadata,
    systemPageRange: row.systemPageRange,
    history: row.history,
    draftIndexes: row.draftIndexes,
    createTime: row.createTime,
    updateTime: row.updateTime,
    indexStatus: row.indexStatus,
    indexError: row.indexError,
    indexErrorMsg: row.indexErrorMsg,
    trainingIndexSize: row.trainingIndexSize,
    synonymVersion: row.synonymVersion,
    synonymRebuildingVersion: row.synonymRebuildingVersion
  })
}));
export type DatasetDataDTO = z.infer<typeof DatasetDataReadSchema>;

/** 仅引用详情所需极窄读模型（供 `getQuoteData` 使用）。 */
export const DatasetDataQuoteDetailReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  collectionId: true,
  q: true,
  a: true,
  imageId: true
}).transform((row) => ({
  _id: row._id,
  collectionId: row.collectionId,
  q: row.q,
  ...omitUndefinedFields({
    a: row.a,
    imageId: row.imageId
  })
}));
export type DatasetDataQuoteDetailDTO = z.infer<typeof DatasetDataQuoteDetailReadSchema>;

/** 重建索引快照极窄读模型（不读取正文、历史与元数据）。 */
export const DatasetDataRebuildSnapshotReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  collectionId: true,
  updateTime: true,
  indexes: true,
  synonymVersion: true
}).transform((row) => ({
  _id: row._id,
  teamId: row.teamId,
  datasetId: row.datasetId,
  collectionId: row.collectionId,
  indexes: row.indexes,
  ...omitUndefinedFields({
    updateTime: row.updateTime,
    synonymVersion: row.synonymVersion
  })
}));
// 仅写路径携带原始物理引用，不透传到鉴权、展示和对外接口。
export type DatasetDataEditSnapshotDTO = DatasetDataDTO & {
  vectorIds: string[];
  systemVectorIds: string[];
};
export type DatasetDataRebuildSnapshotDTO = z.infer<typeof DatasetDataRebuildSnapshotReadSchema> & {
  vectorIds: string[];
};

/** 向量与全文召回结果回表窄读模型（对应 `datasetDataSelectField`）。 */
export const DatasetDataRecallItemReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  datasetId: true,
  collectionId: true,
  q: true,
  synonymVersion: true,
  teamId: true,
  a: true,
  imageId: true,
  imageDescMap: true,
  chunkIndex: true,
  indexes: true,
  metadata: true
})
  .extend({
    updateTime: TolerantPersistedDateWithFallbackSchema
  })
  .transform((row) => ({
    _id: row._id,
    datasetId: row.datasetId,
    collectionId: row.collectionId,
    updateTime: row.updateTime,
    q: row.q,
    teamId: row.teamId,
    chunkIndex: row.chunkIndex,
    indexes: row.indexes,
    ...omitUndefinedFields({
      synonymVersion: row.synonymVersion,
      a: row.a,
      imageId: row.imageId,
      imageDescMap: row.imageDescMap,
      metadata: row.metadata
    })
  }));
export type DatasetDataRecallItemDTO = z.infer<typeof DatasetDataRecallItemReadSchema>;

/** 对话引用及集合引用分页窄读模型（对应 `quoteDataFieldSelector`）。 */
export const DatasetDataQuoteItemReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  q: true,
  a: true,
  imageId: true,
  history: true,
  chunkIndex: true,
  metadata: true
})
  .extend({
    updateTime: TolerantPersistedDateWithFallbackSchema
  })
  .transform((row) => ({
    _id: row._id,
    teamId: row.teamId,
    datasetId: row.datasetId,
    q: row.q,
    updateTime: row.updateTime,
    chunkIndex: row.chunkIndex,
    ...omitUndefinedFields({
      a: row.a,
      imageId: row.imageId,
      history: row.history,
      metadata: row.metadata
    })
  }));
export type DatasetDataQuoteItemDTO = z.infer<typeof DatasetDataQuoteItemReadSchema>;

/** 音视频轻量时间轴投影窄读模型：仅拉取分块 ID、序号与时间轴元数据，避免加载正文与索引。 */
export const DatasetDataMediaTimelineItemReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  chunkIndex: true,
  metadata: true
}).transform((row) => ({
  _id: row._id,
  chunkIndex: row.chunkIndex,
  ...omitUndefinedFields({
    metadata: row.metadata
  })
}));
export type DatasetDataMediaTimelineItemDTO = z.infer<
  typeof DatasetDataMediaTimelineItemReadSchema
>;

/** 分块列表页窄读模型（对应 `data/v2/list`，缺失 `createTime` 交由上层按 ID 时间戳兜底）。 */
export const DatasetDataListItemReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  datasetId: true,
  collectionId: true,
  createTime: true,
  q: true,
  a: true,
  chunkIndex: true,
  imageId: true,
  metadata: true,
  indexStatus: true,
  indexError: true,
  indexErrorMsg: true,
  systemPageRange: true
}).transform((row) => ({
  _id: row._id,
  datasetId: row.datasetId,
  collectionId: row.collectionId,
  q: row.q,
  chunkIndex: row.chunkIndex,
  ...omitUndefinedFields({
    createTime: row.createTime,
    a: row.a,
    imageId: row.imageId,
    metadata: row.metadata,
    indexStatus: row.indexStatus,
    indexError: row.indexError,
    indexErrorMsg: row.indexErrorMsg,
    systemPageRange: row.systemPageRange
  })
}));
export type DatasetDataListItemDTO = z.infer<typeof DatasetDataListItemReadSchema>;

/** 检索结果同义词装饰回查窄读模型。 */
export const DatasetDataSynonymSnapshotReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  synonymVersion: true,
  q: true,
  a: true,
  imageDescMap: true
})
  .extend({
    updateTime: TolerantPersistedDateWithFallbackSchema
  })
  .transform((row) => ({
    _id: row._id,
    teamId: row.teamId,
    datasetId: row.datasetId,
    q: row.q,
    updateTime: row.updateTime,
    ...omitUndefinedFields({
      synonymVersion: row.synonymVersion,
      a: row.a,
      imageDescMap: row.imageDescMap
    })
  }));
export type DatasetDataSynonymSnapshotDTO = z.infer<typeof DatasetDataSynonymSnapshotReadSchema>;

export const DatasetDataDeletionReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  collectionId: true,
  imageId: true
});

/** 归档导出图片键流式游标窄读模型。 */
export const DatasetDataArchiveImageReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  collectionId: true,
  imageId: true
}).extend({
  imageId: z.string()
});
export type DatasetDataArchiveImageDTO = z.infer<typeof DatasetDataArchiveImageReadSchema>;

/** Cron 失效数据清理范围窄读模型。 */
export const DatasetDataScopeRefReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  teamId: true,
  datasetId: true,
  collectionId: true
});
export type DatasetDataScopeRefDTO = z.infer<typeof DatasetDataScopeRefReadSchema>;

/** 训练编辑前读取正文与图片引用的窄读模型。 */
export const DatasetDataEditableTrainingItemReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  q: true,
  a: true,
  imageId: true,
  indexes: true
}).transform((row) => ({
  _id: row._id,
  q: row.q,
  indexes: row.indexes,
  ...omitUndefinedFields({
    a: row.a,
    imageId: row.imageId
  })
}));
export type DatasetDataEditableTrainingItemDTO = z.infer<
  typeof DatasetDataEditableTrainingItemReadSchema
>;

/** 文档 Worker 分块处理极窄读模型（对应 `datasetTrainingIndexWorkProjection`）。 */
export const DatasetDataTrainingWorkItemReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  tmbId: true,
  q: true,
  a: true,
  imageId: true,
  imageDescMap: true,
  draftIndexes: true,
  indexStatus: true,
  trainingIndexSize: true
}).transform((row) => ({
  _id: row._id,
  tmbId: row.tmbId,
  q: row.q,
  ...omitUndefinedFields({
    a: row.a,
    imageId: row.imageId,
    imageDescMap: row.imageDescMap,
    draftIndexes: row.draftIndexes,
    indexStatus: row.indexStatus,
    trainingIndexSize: row.trainingIndexSize
  })
}));
export type DatasetDataTrainingWorkItemDTO = z.infer<typeof DatasetDataTrainingWorkItemReadSchema>;

/** Pro 增强步骤状态校验极窄读模型。 */
export const DatasetDataEnhancementStateReadSchema = DatasetDataBaseReadSchema.pick({
  _id: true,
  indexStatus: true,
  indexError: true
}).transform((row) => ({
  _id: row._id,
  ...omitUndefinedFields({
    indexStatus: row.indexStatus,
    indexError: row.indexError
  })
}));
export type DatasetDataEnhancementStateDTO = z.infer<typeof DatasetDataEnhancementStateReadSchema>;

/**
 * 集合 QA 导出宽容流式读模型：
 * 省略 EntityId 与无关字段校验，保证历史 `.lean()` 脏行在导出时不静默丢行。
 */
export const DatasetDataCollectionExportRowReadSchema = z
  .object({
    q: nullishToDefault(z.string(), ''),
    a: optionalNullToUndefined(z.string())
  })
  .transform((row) => ({
    q: row.q,
    ...omitUndefinedFields({
      a: row.a
    })
  }));
export type DatasetDataCollectionExportRowDTO = z.infer<
  typeof DatasetDataCollectionExportRowReadSchema
>;

const ExportBackupIndexElementReadSchema = z.object({
  type: DatasetDataIndexTypeDefaultReadSchema,
  text: nullishToDefault(z.string(), ''),
  dataId: optionalNullToUndefined(z.string())
});

const ExportBackupIndexesReadSchema = z
  .unknown()
  .optional()
  .transform((val) => {
    if (!Array.isArray(val)) return [];
    return val.flatMap((item) => {
      if (!isPlainRecord(item)) return [];
      const parsed = ExportBackupIndexElementReadSchema.safeParse({
        type: item.type,
        text: typeof item.text === 'string' ? item.text : undefined,
        dataId: typeof item.dataId === 'string' ? item.dataId : undefined
      });
      return parsed.success ? [parsed.data] : [];
    });
  });

const normalizeBackupCollectionId = (val: unknown): string => {
  if (val === null || val === undefined) {
    return '';
  }
  if (typeof val === 'string') {
    return normalizeEntityId(val);
  }
  if (typeof val === 'object' && 'toHexString' in val && typeof val.toHexString === 'function') {
    return normalizeEntityId(String(val.toHexString()));
  }
  return normalizeEntityId(String(val));
};

/**
 * 全库备份导出游标候选极窄读模型：
 * 仅投影 `_id` 与 `collectionId`，供上层按批完成 ACL、清理态与媒体集合过滤后再按 `rowKey` 取正文；
 * `collectionId` 经 `normalizeEntityId` 规范化，缺省或 `null` 时保留为空串 `''` 以兼容历史宽容语义。
 */
export const DatasetDataBackupExportCursorItemReadSchema = z.object({
  _id: EntityIdSchema,
  /** 供 `findBackupExportRowsByIds` 回查正文的不透明行键（对上层无业务含义，保留底层存储主键形态）。 */
  rowKey: z.string().min(1),
  collectionId: z.unknown().optional().transform(normalizeBackupCollectionId)
});
export type DatasetDataBackupExportCursorItemDTO = z.infer<
  typeof DatasetDataBackupExportCursorItemReadSchema
>;

/**
 * 全库备份导出宽容读模型：
 * 保持与历史 `.lean()` 1:1 兼容，对单条旧记录不做严格类型淘汰，
 * 并在数组元素级隔离异常索引条目（含历史标量 `indexes`），防止有效数据行在备份中静默缺失。
 */
export const DatasetDataBackupExportRowReadSchema = z
  .object({
    _id: EntityIdSchema.optional(),
    q: z
      .unknown()
      .optional()
      .transform((val) => (typeof val === 'string' ? val : '')),
    a: z
      .unknown()
      .optional()
      .transform((val) => (typeof val === 'string' ? val : undefined)),
    indexes: ExportBackupIndexesReadSchema,
    metadata: TolerantMetadataReadSchema
  })
  .transform((row) => ({
    q: row.q,
    indexes: row.indexes,
    ...omitUndefinedFields({
      _id: row._id,
      a: row.a,
      metadata: row.metadata
    })
  }));
export type DatasetDataBackupExportRowDTO = z.infer<typeof DatasetDataBackupExportRowReadSchema>;

export type DatasetDataBackupExportSchemaDTO = {
  maxIndexCount: number;
  hasMetadata: boolean;
};

/* ===== Count / Aggregation DTOs ===== */

export type DatasetDataDatasetCountDTO = {
  datasetId: string;
  total: number;
};

export type DatasetDataCollectionCountDTO = {
  collectionId: string;
  count: number;
};

export type DatasetDataRebuildStatusCounts = {
  rebuildIndexActiveCount: number;
  rebuildIndexFailedCount: number;
  rebuildSynonymActiveCount: number;
  rebuildSynonymFailedCount: number;
};

export type DatasetDataTrainingStatusCounts = DatasetDataRebuildStatusCounts & {
  imageParseActiveCount: number;
  imageParseErrorCount: number;
  imageActiveCount: number;
  imageErrorCount: number;
  autoActiveCount: number;
  autoErrorCount: number;
  indexActiveCount: number;
  indexErrorCount: number;
};

export type DatasetDataCollectionTrainingStatusCounts = DatasetDataTrainingStatusCounts & {
  collectionId: string;
};

export type DatasetDataCollectionDetailCounts = DatasetDataTrainingStatusCounts & {
  count: number;
  trainedCount: number;
  rebuildIndexRunningCount: number;
  rebuildSynonymRunningCount: number;
};

/* ===== Write Schemas & Types ===== */

export const DatasetDataIndexItemWriteSchema = z.object({
  type: DatasetDataIndexTypeWriteSchema.optional(),
  dataId: z.string(),
  text: z.string()
});
export type DatasetDataIndexItemWriteInput = z.input<typeof DatasetDataIndexItemWriteSchema>;

export const DatasetDataDraftIndexWriteSchema = z.object({
  type: DatasetDataIndexTypeWriteSchema.optional(),
  text: z.string()
});
export type DatasetDataDraftIndexWriteInput = z.input<typeof DatasetDataDraftIndexWriteSchema>;

export const DatasetDataHistoryWriteSchema = z.object({
  q: z.string().optional(),
  a: z.string().optional(),
  updateTime: PersistedDateSchema.nullable().optional()
});
export type DatasetDataHistoryWriteInput = z.input<typeof DatasetDataHistoryWriteSchema>;

export const CreateDatasetDataWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  collectionId: EntityIdStringSchema,
  q: z.string().optional(),
  a: z.string().optional(),
  imageId: z.string().optional(),
  imageDescMap: StringRecordSchema.optional(),
  metadata: PlainRecordSchema.optional(),
  systemPageRange: DatasetDataSystemPageRangeSchema.optional(),
  history: z.array(DatasetDataHistoryWriteSchema).optional(),
  // 创建契约对齐 Mongo Schema required 约束：正式索引 dataId/text 与草稿 text 长度至少为 1；
  // 仅收紧创建路径，保留现有更新路径（DatasetDataIndexItemWriteSchema / DatasetDataDraftIndexWriteSchema）行为。
  indexes: z
    .array(
      DatasetDataIndexItemWriteSchema.extend({
        dataId: z.string().min(1),
        text: z.string().min(1)
      })
    )
    .optional(),
  draftIndexes: z
    .array(
      DatasetDataDraftIndexWriteSchema.extend({
        text: z.string().min(1)
      })
    )
    .optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional(),
  chunkIndex: z.number().optional(),
  indexStatus: DatasetDataStoredIndexStatusWriteSchema.optional(),
  indexError: z.boolean().optional(),
  indexErrorMsg: z.string().optional(),
  trainingIndexSize: z.number().optional(),
  synonymVersion: z.number().optional(),
  synonymRebuildingVersion: z.number().optional()
});
export type CreateDatasetDataWriteInput = z.input<typeof CreateDatasetDataWriteSchema>;

export type DatasetDataTrainingWorkMode = 'allTraining' | 'documentWork' | 'runnable';

export type DatasetDataRebuildBatchClaim = {
  pending:
    | DatasetDataIndexStageEnum.rebuildIndexPending
    | DatasetDataIndexStageEnum.rebuildSynonymPending;
  running:
    | DatasetDataIndexStageEnum.rebuildIndexRunning
    | DatasetDataIndexStageEnum.rebuildSynonymRunning;
  ids: readonly string[];
};

export type DatasetDataDeleteScope =
  | {
      teamId: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      collectionId?: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId: string;
      datasetIds?: readonly string[];
      collectionId?: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId?: string;
      datasetIds: readonly string[];
      collectionId?: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      collectionId: string;
      collectionIds?: readonly string[];
    }
  | {
      teamId?: string;
      datasetId?: string;
      datasetIds?: readonly string[];
      collectionId?: string;
      collectionIds: readonly string[];
    };

export type DatasetDataRepository = {
  findById: (params: { id: string } & DbReadOptions) => Promise<DatasetDataDTO | null>;

  findEditSnapshotById: (
    params: { id: string } & DbReadOptions
  ) => Promise<DatasetDataEditSnapshotDTO | null>;
  findQuoteDetailById: (
    params: { id: string } & DbReadOptions
  ) => Promise<DatasetDataQuoteDetailDTO | null>;

  findRebuildSnapshotById: (
    params: { id: string } & DbReadOptions
  ) => Promise<DatasetDataRebuildSnapshotDTO | null>;

  /**
   * 按向量 ID 批查召回分块；同一分块跨批命中时按归一化小写 `_id` 去重，仅返回一次（保留首次出现顺序）。
   * 非法 `teamId`、无合法 `datasetIds` / `collectionIds`、空或全空 `vectorIds` 及无匹配均返回 `[]`（不抛错）；
   * 可选传入 `tx`（须与当前仓储方言一致，外方言 `tx` 在入参解析与空输入早退前 fail-closed 拒绝），支持 `useReadReplica`。
   * `dataset_datas` 无软删除过滤中间件。
   */
  findRecallItemsByVectorIds: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      collectionIds: readonly string[];
      vectorIds: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataRecallItemDTO[]>;

  findQuoteItemsByIds: (
    params: {
      ids: readonly string[];
      collectionIds: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataQuoteItemDTO[]>;

  findQuoteCenterById: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      id: string;
      beforeChatTime: Date;
    } & DbReadOptions
  ) => Promise<DatasetDataQuoteItemDTO | null>;

  listInitialQuotes: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      beforeChatTime: Date;
      limit: number;
    } & DbReadOptions
  ) => Promise<DatasetDataQuoteItemDTO[]>;

  listAdjacentQuotes: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      direction: 'prev' | 'next';
      cursorId: string;
      cursorChunkIndex: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<DatasetDataQuoteItemDTO[]>;

  listPage: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      searchText?: string;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: DatasetDataListItemDTO[] }>;

  /**
   * 轻量查询音视频集合的时间轴分块投影（仅 `_id / chunkIndex / metadata`），按 `chunkIndex` 升序排列。
   * 非法 ID 返回空结果；传入 `beforeChatTime` 时按对话时间窗口过滤；超过 `limit`（上限 600）时返回 `truncated: true` 与精确总数 `total`。
   * 过渡期暂设为可选（待独立 OceanBase 适配 PR 接入后收紧为必填）。
   */
  listCollectionMediaTimeline?: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      beforeChatTime?: Date;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{
    list: DatasetDataMediaTimelineItemDTO[];
    total: number;
    truncated: boolean;
  }>;

  findSynonymSnapshotsByIds: (
    params: {
      teamId: string;
      datasetIds: readonly string[];
      ids: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataSynonymSnapshotDTO[]>;

  iterateArchiveImageFilesByCollectionIds: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
      batchSize?: number;
    } & DbReadOptions
  ) => AsyncGenerator<DatasetDataArchiveImageDTO>;

  listUpdateTimeScopes: (
    params: { start: Date; end: Date } & DbReadOptions
  ) => Promise<DatasetDataScopeRefDTO[]>;

  iterateCollectionExportRows: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      beforeUpdateTime?: Date;
      limit?: number;
      batchSize?: number;
      signal?: AbortSignal;
    } & DbReadOptions
  ) => AsyncGenerator<DatasetDataCollectionExportRowDTO>;

  /**
   * 按 `(teamId, datasetId, _id)` 复合索引游标分批扫描全库备份候选分块：
   * - 非法 `teamId`、`datasetId` 或 `afterId`（含空串、裸 ID 与畸形游标）不抛错，直接返回 `{ items: [] }`；无命中返回 `{ items: [] }` 且无 `nextCursor`。
   * - 严格按 `_id` 升序扫描（Mongo 遵循 BSON 规范序并在不透明游标 `nextCursor` 中保留底层主键形态，支持字符串与 ObjectId 混合主键无缝跨页续读）；`afterId` 仅接受本方法返回的 `nextCursor`，且 `nextCursor` 始终取自本批最后一条原始扫描文档。
   * - `items[].collectionId` 经 `normalizeEntityId` 规范为小写（缺失或 `null` 归一为 `''`）；`items[].rowKey` 为不透明行键，供 `findBackupExportRowsByIds` 精确回查正文。
   * - 不包含集合软删/清理态过滤（`dataset_datas` 无软删列，清理中集合、ACL 与媒体集合由调用方按批过滤）。
   * - 只读方法，不要求在事务内调用，支持透传可选 `tx` 与 `useReadReplica`。
   * - 过渡期暂设为可选（待独立 OceanBase 适配 PR 接入后收紧为必填）。
   */
  listBackupExportCursorBatch?: (
    params: {
      teamId: string;
      datasetId: string;
      afterId?: string;
      batchSize?: number;
    } & DbReadOptions
  ) => Promise<{
    items: DatasetDataBackupExportCursorItemDTO[];
    nextCursor?: string;
  }>;

  /**
   * 按不透明行键列表分片回查全库备份导出正文行：
   * - 非法 `teamId`、`datasetId`、空 `ids` 或全部条目均非合法行键时返回 `[]`（不抛错）；混合输入中的裸 ID 或非法条目会被忽略。
   * - `ids` 仅接受 `listBackupExportCursorBatch` 返回的不透明 `rowKey`，按原始存储主键形态精确匹配（不触发隐式转型，也不按小写 hex 合并相同值但不同存储类型的真实记录）。
   * - 对精确行键按首次出现顺序去重并严格按去重后的入参顺序返回结果，缺失或不属于当前 `(teamId, datasetId)` 的键会被静默省略；查询按 `MAX_MONGO_INSERT_CHUNK_SIZE` 有界分片，并对历史脏字段宽容归一。
   * - 不包含集合软删/清理态过滤，清理中集合与权限范围由调用方在回查前过滤。
   * - 只读方法，不要求在事务内调用，支持透传可选 `tx` 与 `useReadReplica`。
   * - 过渡期暂设为可选（待独立 OceanBase 适配 PR 接入后收紧为必填）。
   */
  findBackupExportRowsByIds?: (
    params: {
      teamId: string;
      datasetId: string;
      ids: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataBackupExportRowDTO[]>;

  /** 过渡期保留旧备份导出方法（由既有 OceanBase 实现继续提供，待独立 OceanBase 适配 PR 迁移至游标接口后收口）。 */
  getBackupExportSchema?: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds?: readonly string[];
      excludedCollectionIds?: readonly string[];
      maxRows?: number;
    } & DbReadOptions
  ) => Promise<DatasetDataBackupExportSchemaDTO>;

  iterateBackupExportRows?: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds?: readonly string[];
      excludedCollectionIds?: readonly string[];
      maxRows?: number;
      signal?: AbortSignal;
    } & DbReadOptions
  ) => AsyncGenerator<DatasetDataBackupExportRowDTO>;

  existsExactContent: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      q: string;
      a?: string;
    } & DbReadOptions
  ) => Promise<boolean>;

  listReferencedVectorIds: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    vectorIds: string[];
  }) => Promise<string[]>;
  /**
   * 按批次（单次最多 500 行，无偏移分页，含无向量分块）读取待删分块及关联向量 ID；
   * 传入 `collectionIds: 'all'` 时按 `collectionId` 升序覆盖整库（含已失去集合记录的分块），
   * 传入数组时忽略其中非法 ID（空数组或全非法返回 `[]`）；
   * 损坏分块返回 `{ invalidCollectionId }` 而非跳过，避免调用方提前移除父资源删除标记；
   * 返回 DTO 的 `datasetId` 统一归一化为小写 24-hex `EntityId`。
   * 非法 `teamId` 或 `datasetId` 抛错（不返回空批次）；强制走主库读取，可选传入 `tx`（外方言 `tx` 在 ID 校验前 fail-closed 拒绝）。
   * `dataset_datas` 无软删除过滤中间件。
   */
  listDeletionBatch: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[] | 'all';
    } & DbWriteOptions
  ) => Promise<
    (
      | (z.infer<typeof DatasetDataDeletionReadSchema> & { datasetId: string; vectorIds: string[] })
      | { invalidCollectionId: string }
    )[]
  >;
  deleteBatch: (
    params: {
      teamId: string;
      datasetId: string;
      ids: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
  listVectorTargets: (params: {
    teamId: string;
    datasetIds: readonly string[];
    collectionIds?: readonly string[];
    afterId?: string;
    tx: DbSession;
  }) => Promise<{ _id: string; datasetId: string; collectionId: string; vectorIds: string[] }[]>;
  /** 按单集合有界分页读取待清空分块及其已写入向量 ID（含尚无向量的待索引分块），供同步原地更新 `clearing` 子阶段逐批清理。 */
  listBatchForClearing: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    limit: number;
    tx: DbSession;
  }) => Promise<{ _id: string; vectorIds: string[] }[]>;

  existsBySynonymVersionNotEqual: (
    params: {
      teamId: string;
      datasetId: string;
      version: number;
    } & DbReadOptions
  ) => Promise<boolean>;

  countByDatasets: (
    params: {
      scopes: readonly { teamId: string; datasetId: string }[];
    } & DbReadOptions
  ) => Promise<DatasetDataDatasetCountDTO[]>;

  countByCollections: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataCollectionCountDTO[]>;

  countTrainingStatusByCollections: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
    } & DbReadOptions
  ) => Promise<DatasetDataCollectionTrainingStatusCounts[]>;

  getCollectionTrainingDetailCounts: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
    } & DbReadOptions
  ) => Promise<DatasetDataCollectionDetailCounts | null>;

  existsTrainingWork: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId?: string;
      collectionIds?: readonly string[];
      excludedCollectionIds?: readonly string[];
      mode: DatasetDataTrainingWorkMode;
      synonymEnabled?: boolean;
    } & DbReadOptions
  ) => Promise<boolean>;

  existsRunnableWorkItem: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      id: string;
      indexStatus?: string;
      synonymEnabled: boolean;
    } & DbReadOptions
  ) => Promise<boolean>;

  findCollectionIdsWithRunnableIndex: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
      synonymEnabled: boolean;
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 批次事务内仅读取调用方给出的活跃文档，按文档、分块 ID 升序排除断点。空列表返回空，非法查询 ID 或坏行抛错。 */
  listRebuildPage: (
    params: {
      teamId: string;
      datasetId: string;
      collectionIds: readonly string[];
      after?: { collectionId: string; dataId: string };
      synonymVersion?: number;
      limit: number;
    } & Pick<DbReadOptions, 'tx'>
  ) => Promise<{ _id: string; collectionId: string }[]>;

  listRunnableIndexWork: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      synonymEnabled: boolean;
      limit?: number;
    } & DbReadOptions
  ) => Promise<DatasetDataTrainingWorkItemDTO[]>;

  findRunnableIndexWorkById: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      id: string;
      synonymEnabled: boolean;
    } & DbReadOptions
  ) => Promise<DatasetDataTrainingWorkItemDTO | null>;

  claimRebuildBatchRunning: (params: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    synonymEnabled: boolean;
    claims: readonly DatasetDataRebuildBatchClaim[];
    tx?: DbSession;
  }) => Promise<DatasetDataTrainingWorkItemDTO[]>;

  findTrainingTaskById: (
    params: {
      id: string;
      scope?: { teamId: string; datasetId: string; collectionId: string };
    } & DbReadOptions
  ) => Promise<DatasetDataDTO | null>;

  findEditableTrainingItem: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      taskId: string;
      onlyWithError: boolean;
    } & DbReadOptions
  ) => Promise<DatasetDataEditableTrainingItemDTO | null>;

  findEnhancementStateById: (
    params: {
      id: string;
      teamId: string;
      datasetId: string;
      collectionId: string;
    } & DbReadOptions
  ) => Promise<DatasetDataEnhancementStateDTO | null>;

  commitEnhancementStage: (
    params: {
      id: string;
      teamId: string;
      datasetId: string;
      collectionId: string;
      expectedStatus: DatasetDataIndexStageEnum;
      nextStatus: DatasetDataIndexStageEnum;
      patch?: { q?: string; imageDescMap?: Record<string, string> };
      draftIndexes?: readonly DatasetDataDraftIndexWriteInput[];
    } & DbWriteOptions
  ) => Promise<'committed' | 'already_committed' | 'aborted'>;

  markRunnableWorkItemFailed: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      id: string;
      expectedStatus?: string;
      synonymEnabled: boolean;
      errorMsg: string;
    } & DbWriteOptions
  ) => Promise<boolean>;

  advanceRunnableWorkItemStage: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      id: string;
      expectedStatus: DatasetDataIndexStageEnum;
      nextStatus: DatasetDataIndexStageEnum;
      synonymEnabled: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  markCollectionsRebuildPending: (
    params: {
      teamId: string;
      datasetId: string;
      dataIds: readonly string[];
      indexStatus:
        | DatasetDataIndexStageEnum.rebuildIndexPending
        | DatasetDataIndexStageEnum.rebuildSynonymPending;
      synonymVersion?: number;
    } & DbWriteOptions
  ) => Promise<number>;

  advanceImageParseWithEdit: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      taskId?: string;
      onlyWithError: boolean;
      edit: { q?: string; a?: string; chunkIndex?: number };
      /** 仅当正文/答案确实变化时为 true（原样确认/只改序号必须保留页码定位）。 */
      clearPageRange?: boolean;
      nextStatus: DatasetDataIndexStageEnum.auto | DatasetDataIndexStageEnum.index;
    } & DbWriteOptions
  ) => Promise<number>;

  retryEditableDocumentTrainingItems: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      taskId?: string;
      onlyWithError: boolean;
      edit: { q?: string; a?: string; chunkIndex?: number };
      /** 仅当正文/答案确实变化时为 true（原样确认/只改序号必须保留页码定位）。 */
      clearPageRange?: boolean;
    } & DbWriteOptions
  ) => Promise<number>;

  retryFailedTrainingItems: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      taskId?: string;
    } & DbWriteOptions
  ) => Promise<number>;

  markCancelledInitialTrainingError: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      id: string;
      errorMsg: string;
    } & DbWriteOptions
  ) => Promise<number>;

  createMany: (
    params: { items: readonly CreateDatasetDataWriteInput[] } & DbWriteOptions
  ) => Promise<DatasetDataDTO[]>;

  /**
   * 更新正文与索引；按乐观锁前置条件命中返回 `1`（同毫秒等值重放仍为 `1`），条件失配或记录不存在返回 `0`。
   * 非法 `id` 返回 `0`（不抛错）；可选传入 `tx`（须与当前仓储方言一致，外方言 `tx` 在 ID 校验前 fail-closed 拒绝）。
   */
  updateContentAndIndexes: (
    params: {
      id: string;
      q: string;
      a: string;
      indexes: readonly DatasetDataIndexItemWriteInput[];
      /** 正文 q/a 确实变化时由调用方置 true：同一次更新里清除系统页码（页码失效）。 */
      clearPageRange?: boolean;
      metadata?: Record<string, unknown>;
      imageDescMap?: Record<string, string>;
      history?: readonly DatasetDataHistoryWriteInput[];
      expectedVectorIds?: readonly string[];
      expectedUpdateTime?: Date | null;
      expectedIndexStatus?: string;
      expectedIndexErrorMode?: 'error' | 'notError';
      synonymVersion?: number;
      clearSynonymRebuildingVersion?: boolean;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  updateRebuiltIndexes: (
    params: {
      id: string;
      expectedVectorIds?: readonly string[];
      expectedUpdateTime: Date | null;
      indexes: readonly DatasetDataIndexItemWriteInput[];
      updateTime?: Date;
      synonymVersion?: number;
      clearSynonymRebuildingVersion?: boolean;
    } & DbWriteOptions
  ) => Promise<number>;

  /**
   * 更新系统索引与正文；按乐观锁前置条件命中返回 `1`（同毫秒等值重放仍为 `1`），条件失配或记录不存在返回 `0`。
   * 非法 `id` 返回 `0`（不抛错）；可选传入 `tx`（须与当前仓储方言一致，外方言 `tx` 在 ID 校验前 fail-closed 拒绝）。
   */
  updateSystemIndexesAndContent: (
    params: {
      id: string;
      q: string;
      a: string;
      metadata?: Record<string, unknown>;
      /** 正文 q/a 确实变化时由调用方置 true：同一次更新里清除系统页码（页码失效）。 */
      clearPageRange?: boolean;
      history?: readonly DatasetDataHistoryWriteInput[];
      replaceAllIndexes: boolean;
      nextIndexes: readonly DatasetDataIndexItemWriteInput[];
      expectedVectorIds?: readonly string[];
      expectedUpdateTime?: Date | null;
      expectedIndexStatus?: string;
      requireIndexError?: boolean;
      synonymVersion?: number;
      clearSynonymRebuildingVersion?: boolean;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /**
   * 替换指定自定义索引；按乐观锁前置条件命中返回 `1`（同毫秒等值重放仍为 `1`），条件失配、目标向量缺失或记录不存在返回 `0`。
   * 非法 `id` 返回 `0`（不抛错）；可选传入 `tx`（须与当前仓储方言一致，外方言 `tx` 在 ID 校验前 fail-closed 拒绝）。
   */
  replaceCustomIndex: (
    params: {
      id: string;
      oldVectorId: string;
      newIndex: DatasetDataIndexItemWriteInput;
      expectedUpdateTime?: Date | null;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  prependCustomIndex: (
    params: {
      id: string;
      newIndex: DatasetDataIndexItemWriteInput;
      expectedUpdateTime?: Date | null;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  removeCustomIndex: (
    params: {
      id: string;
      vectorId: string;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  deleteById: (params: { id: string } & DbWriteOptions) => Promise<number>;

  /** 在单集合作用域内按 ID 批量精确删除分块，供同步原地更新 `clearing` 子阶段按页提交。 */
  deleteByIds: (
    params: {
      teamId: string;
      datasetId: string;
      collectionId: string;
      ids: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  deleteByScope: (
    params: { scope: DatasetDataDeleteScope; maxTimeMs?: number } & DbWriteOptions
  ) => Promise<number>;
};
