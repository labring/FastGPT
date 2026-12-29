import { EmbeddingModelDataSchema, LLMModelDataSchema } from '../ai/model/schema';
import type { DatasetModelIssue } from '../ai/model/issue';
import {
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  DatasetSearchModeEnum,
  DatasetStatusEnum,
  DatasetTypeEnum,
  SearchScoreTypeEnum,
  TrainingModeEnum,
  CollectionTrainingStatusEnum,
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  ParagraphChunkAIModeEnum,
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTagTypeMap
} from './constants';
import {
  ApiDatasetServerSchema,
  APIFileServerSchema,
  DingtalkServerSchema,
  FeishuServerSchema,
  YuqueServerSchema
} from './apiDataset/type';
import { SourceMemberSchema } from '../../support/user/type';
import {
  DATASET_DATA_STORED_INDEX_STATUS_VALUES,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from './data/constants';
import { FolderAccessModeSchema, ParentIdSchema } from '../../common/parentFolder/type';
import z from 'zod';
import type { ZodOpenApiMetadata } from 'zod-openapi';
import { ObjectIdSchema } from '../../common/type/mongo';
import { PermissionSchema } from '../../support/permission/controller';
import { IntSchema, NumSchema } from '../../common/zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../common/zod/enum';
import { LOGO_ICON } from '../../common/system/constants';

/* ===== Tag Type ===== */
/** 标签类型枚举 */
export { DatasetCollectionTagTypeEnum, DatasetCollectionTagTypeMap };
export type DatasetCollectionTagType = `${DatasetCollectionTagTypeEnum}`;

export const DatasetCollectionTagTypeReadSchema = fallbackEnum(DatasetCollectionTagTypeEnum);
export type DatasetCollectionTagTypeRead = z.infer<typeof DatasetCollectionTagTypeReadSchema>;
export const DatasetCollectionTagTypeWriteSchema = strictEnum(DatasetCollectionTagTypeEnum, {
  reason: '知识库集合标签类型决定值存储格式与校验规则，创建后不可变更，写路径必须拒绝未知类型'
});

const DatasetCollectionTagTypeDefaultReadSchema = z
  .preprocess(
    (value) =>
      value === undefined || value === null ? DatasetCollectionTagTypeEnum.string : value,
    DatasetCollectionTagTypeReadSchema
  )
  .meta({
    description: '标签类型：string(默认)/number/datetime/array',
    override: ({ jsonSchema }) => {
      jsonSchema.type = 'string';
      jsonSchema.enum = Object.values(DatasetCollectionTagTypeReadSchema.unwrap().enum);
      jsonSchema.default = DatasetCollectionTagTypeEnum.string;
    }
  } satisfies ZodOpenApiMetadata);

/** 选项类标签的预设选项，空选项由前端草稿过滤后再提交。 */
export const DatasetCollectionTagOptionsSchema = z
  .array(z.string().trim().min(1))
  .meta({ description: '选项类标签的预设选项' });

/** Collection 标签值字段：string/number 存对应值，datetime 存 UTC 毫秒时间戳，array 存 string 数组 */
export const CollectionTagValueFieldSchema = z.union([z.string(), z.number(), z.array(z.string())]);

/** Collection API 的兼容标签输入/展示格式：旧标签名或带名称和值的新格式。 */
export const CollectionTagLabelSchema = z.union([
  z.string(),
  z.object({
    tag: z.string(),
    value: CollectionTagValueFieldSchema
  })
]);
export type CollectionTagLabelType = z.infer<typeof CollectionTagLabelSchema>;

/** Collection 标签值类型（新格式） */
export const CollectionTagValueSchema = z.object({
  tagId: z.string().meta({ description: '引用 dataset_collection_tags_v2._id' }),
  value: CollectionTagValueFieldSchema.meta({
    description:
      '标签值。string/number 类型存对应值，datetime 类型存 UTC 毫秒时间戳，array 类型存 string 数组'
  })
});
export type CollectionTagValueType = z.infer<typeof CollectionTagValueSchema>;

/** 详情页按标签值筛选的单条条件。同一标签多值为 OR，不同标签由调用方做 AND。 */
export const CollectionTagFilterItemSchema = z.object({
  tagId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '标签 ID'
  }),
  values: z
    .array(z.union([z.string().min(1), z.number().finite()]))
    .min(1)
    .meta({
      example: ['PRD'],
      description:
        '选中的标签值。文本/选项为字符串，数字为数值，日期为 UTC 毫秒时间戳。同一标签多值为 OR'
    })
});
export type CollectionTagFilterItem = z.infer<typeof CollectionTagFilterItemSchema>;

/* ===== Chunk ===== */
export const DatasetCollectionDataProcessModeWriteSchema = strictEnum(
  DatasetCollectionDataProcessModeEnum,
  {
    reason: '集合分块与训练模式写入入参决定解析与建索引管线，非法值须拒绝'
  }
);
export const DatasetCollectionDataProcessModeOptionalReadSchema = optionalFallbackEnum(
  DatasetCollectionDataProcessModeEnum
);

const ChunkTriggerConfigTypeWriteSchema = strictEnum(ChunkTriggerConfigTypeEnum, {
  reason: '分块触发条件写入入参决定分块阈值计算，非法值须拒绝'
});
const ChunkSettingModeWriteSchema = strictEnum(ChunkSettingModeEnum, {
  reason: '分块参数模式写入入参决定系统默认、自定义或智能分块路由，非法值须拒绝'
});
const DataChunkSplitModeWriteSchema = strictEnum(DataChunkSplitModeEnum, {
  reason: '分块拆分模式写入入参决定切分算法，非法值须拒绝'
});
const ParagraphChunkAIModeWriteSchema = strictEnum(ParagraphChunkAIModeEnum, {
  reason: '段落分块 AI 模式写入入参决定模型预处理策略，非法值须拒绝'
});

export const ChunkSettingsSchema = z.object({
  trainingType: DatasetCollectionDataProcessModeWriteSchema.optional().meta({
    description: '训练类型'
  }),

  chunkTriggerType: ChunkTriggerConfigTypeWriteSchema.optional().meta({
    description: '分块触发时机'
  }),
  chunkTriggerMinSize: NumSchema.optional().meta({ description: '分块触发最小大小' }),

  dataEnhanceCollectionName: z.boolean().optional().meta({ description: '增加集合名到分块里' }),
  imageIndex: z.boolean().optional().meta({ description: '图片索引' }),
  autoIndexes: z.boolean().optional().meta({ description: '自动生成索引' }),
  indexPrefixTitle: z.boolean().optional().meta({ description: '索引前缀标题' }),

  chunkSettingMode: ChunkSettingModeWriteSchema.optional().meta({
    description: '系统参数/自定义参数'
  }),
  chunkSplitMode: DataChunkSplitModeWriteSchema.optional().meta({ description: '分块拆分模式' }),
  paragraphChunkAIMode: ParagraphChunkAIModeWriteSchema.optional().meta({
    description: '段落分块 AI 模式'
  }),
  paragraphChunkDeep: NumSchema.optional().meta({ description: '段落分块深度' }),
  paragraphChunkMinSize: NumSchema.optional().meta({ description: '段落分块最小大小' }),
  chunkSize: NumSchema.optional().meta({ description: '分块大小' }),
  chunkSplitter: z.string().optional().meta({ description: '自定义最高优先分割符号' }),
  indexSize: NumSchema.optional().meta({ description: '索引大小' }),
  qaPrompt: z.string().optional().meta({ description: 'QA 拆分提示词' })
});
export type ChunkSettingsType = z.infer<typeof ChunkSettingsSchema>;

/** 分块配置读契约：历史或高版本未知可选枚举降级为 undefined，不中断知识库与集合读取。 */
export const ChunkSettingsReadSchema = ChunkSettingsSchema.extend({
  trainingType: DatasetCollectionDataProcessModeOptionalReadSchema.meta({
    description: '训练类型'
  }),
  chunkTriggerType: optionalFallbackEnum(ChunkTriggerConfigTypeEnum).meta({
    description: '分块触发时机'
  }),
  chunkSettingMode: optionalFallbackEnum(ChunkSettingModeEnum).meta({
    description: '系统参数/自定义参数'
  }),
  chunkSplitMode: optionalFallbackEnum(DataChunkSplitModeEnum).meta({
    description: '分块拆分模式'
  }),
  paragraphChunkAIMode: optionalFallbackEnum(ParagraphChunkAIModeEnum).meta({
    description: '段落分块 AI 模式'
  })
});

/* ===== Iultmzh file parse config ===== */
// 外部文档解析服务开关,整体校验、整体存取;仅当 collection 的 customPdfParse=true
// 且系统配置了 customPdfParse.url 时生效。缺失字段由读取层按页眉页脚默认删除、附录默认保留、图片识别和图表转表默认关闭补全。
export const sangforFileParseConfigSchema = z
  .object({
    keep_header_footer: z.boolean().optional().meta({
      description: '是否保留页眉页脚，默认关闭（删除页眉页脚）'
    }),
    keep_appendix: z.boolean().optional().meta({
      description: '是否保留附录，默认开启'
    }),
    image_analysis: z.boolean().optional().meta({
      description: '是否保留图片识别（含印章）结果，默认关闭'
    }),
    chart_analysis: z.boolean().optional().meta({
      description: '是否保留图表转表格结果（同时保留原图片），默认关闭'
    })
  })
  .meta({ description: '外部文档解析配置' });
export type IultmzhFileParseConfigType = z.infer<typeof sangforFileParseConfigSchema>;

/* ===== External Dataset (Plugin-based Read-only KB) ===== */
export const ExternalDatasetConfigSchema = z
  .object({
    pluginId: z.string().min(1).meta({ description: '第三方知识库插件 ID' }),
    source: z.string().optional().meta({ description: '插件来源，默认 system' }),
    remoteDatasetId: z
      .string()
      .optional()
      .meta({ description: '远端平台知识库 ID（支持 listDatasets 的插件）' }),
    remoteDatasetName: z.string().optional().meta({ description: '远端平台知识库名称（仅展示）' }),
    secrets: z
      .record(z.string(), z.any())
      .optional()
      .meta({ description: '插件实例配置（密文字段入库加密、接口返回脱敏）' })
  })
  .meta({ description: '第三方只读知识库插件配置' });
export type ExternalDatasetConfigType = z.infer<typeof ExternalDatasetConfigSchema>;

export const ExternalDatasetSupportedEventReadSchema = fallbackEnum([
  'search',
  'validate',
  'listDatasets',
  'getDocument',
  'getChunk',
  'downloadDocument'
] as const);

export const ExternalDatasetRuntimeMetaSchema = z
  .object({
    available: z.boolean().meta({ description: '绑定插件当前是否处于激活可用状态' }),
    reason: z.string().optional().meta({ description: '不可用原因说明' }),
    pluginName: z.any().optional().meta({ description: '插件多语言名称' }),
    pluginAvatar: z.string().optional().meta({ description: '插件图标 URL' }),
    secretSchema: z
      .record(z.string(), z.any())
      .optional()
      .meta({ description: '插件单层配置 Schema' }),
    inputSchema: z
      .record(z.string(), z.any())
      .optional()
      .meta({ description: '插件检索参数能力 Schema' }),
    supportedEvents: z
      .array(ExternalDatasetSupportedEventReadSchema)
      .optional()
      .meta({ description: '插件声明支持的运行时事件集合' })
  })
  .meta({ description: '第三方知识库关联插件的实时元信息' });
export type ExternalDatasetRuntimeMetaType = z.infer<typeof ExternalDatasetRuntimeMetaSchema>;

/* ===== Dataset ===== */
export const DatasetTypeWriteSchema = strictEnum(DatasetTypeEnum, {
  reason: '知识库创建、持久化实体与类型筛选入参必须指定受支持的知识库类型'
});
export const DatasetTypeReadSchema = fallbackEnum(DatasetTypeEnum);
export type DatasetTypeRead = z.infer<typeof DatasetTypeReadSchema>;

export const DatasetStatusReadSchema = fallbackEnum(DatasetStatusEnum);

export const DatasetSchema = z
  .object({
    _id: ObjectIdSchema.meta({ description: '数据集 ID' }),
    parentId: ParentIdSchema.meta({ description: '父级 ID' }),
    ancestorIds: z.array(ObjectIdSchema).optional().meta({
      description: '仅文件夹持久化的祖先目录路径，不包含自身'
    }),
    userId: ObjectIdSchema.optional().meta({ description: '用户 ID', deprecated: true }),
    teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
    tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
    createTime: z.coerce.date().meta({ description: '创建时间' }),
    updateTime: z.coerce.date().meta({ description: '更新时间' }),
    inheritPermission: z.boolean().meta({ description: '继承权限' }),
    collectionPermissionTask: z
      .object({
        enable: z
          .boolean()
          .meta({ description: '正在开启文档权限，false 表示正在清理', example: true })
      })
      .optional()
      .meta({ description: '文档权限切换中，仅公开方向', example: { enable: true } }),
    collectionPermissionEnabled: z
      .boolean()
      .optional()
      .meta({ description: 'collection 级权限开关：false 表示关闭态（默认，可读性等于 dataset）' }),

    avatar: z
      .preprocess((value) => value ?? undefined, z.string().default(LOGO_ICON))
      .meta({ description: '头像' }),
    name: z.string().meta({ description: '名称' }),
    intro: z.string().meta({ description: '简介' }),
    type: DatasetTypeWriteSchema.meta({ description: '数据集类型' }),

    vectorModelId: z.string().optional().meta({ description: '向量模型 ID' }),
    agentModelId: z.string().optional().meta({ description: 'AI 模型 ID' }),
    vlmModelId: z.string().optional().meta({ description: '视觉语言模型 ID' }),
    audioModelId: z.string().optional().meta({ description: '音频理解模型 ID' }),
    videoModelId: z.string().optional().meta({ description: '视频理解模型 ID' }),
    vectorModel: z.string().optional().meta({ description: '向量模型', deprecated: true }),
    agentModel: z.string().optional().meta({ description: 'AI 模型', deprecated: true }),
    vlmModel: z.string().optional().meta({ description: '视觉语言模型', deprecated: true }),

    websiteConfig: z
      .object({
        url: z.string().meta({ description: '网站 URL' }),
        selector: z.string().meta({ description: '网站选择器' })
      })
      .optional()
      .meta({ description: '网站配置' }),
    chunkSettings: ChunkSettingsReadSchema.optional().meta({ description: '分块配置' }),

    sangforFileParseConfig: sangforFileParseConfigSchema
      .optional()
      .meta({ description: '外部文档解析配置' }),

    apiDatasetServer: ApiDatasetServerSchema.optional().meta({ description: 'API 服务器配置' }),
    externalDatasetConfig: ExternalDatasetConfigSchema.optional().meta({
      description: '第三方只读知识库插件配置'
    }),

    deleteTime: z.coerce.date().nullish().meta({ description: '删除时间' }),

    autoSync: z.boolean().optional().meta({ description: '自动同步' }),
    syncAll: z
      .boolean()
      .optional()
      .meta({ description: '是否同步第三方知识库根目录下的新增文件与文件夹' }),
    externalReadUrl: z.string().optional().meta({ description: '外部读取 URL', deprecated: true }),
    defaultPermission: z.number().optional().meta({ description: '默认权限', deprecated: true }),
    apiServer: APIFileServerSchema.optional().meta({
      description: 'API 服务器配置',
      deprecated: true
    }),
    feishuServer: FeishuServerSchema.optional().meta({
      description: '飞书服务器配置',
      deprecated: true
    }),
    yuqueServer: YuqueServerSchema.optional().meta({
      description: '语雀服务器配置',
      deprecated: true
    }),
    dingtalkServer: DingtalkServerSchema.optional().meta({
      description: '钉钉知识库配置',
      deprecated: true
    })
  })
  .meta({ description: '知识库' });
export type DatasetSchemaType = z.infer<typeof DatasetSchema>;
export type DatasetMongoSchemaType = DatasetSchemaType & { modelIssues?: DatasetModelIssue[] };

/**
 * 知识库持久化实体视图（供后端服务与仓储共享）：
 * 保留 `avatar` 与 `createTime` 的可选原语义（不捏造默认图标或伪造创建时间），
 * 同时兼容完整的 `DatasetSchemaType` 传参；HTTP 边界仍由 OpenAPI 响应 Schema 补全展示默认值。
 */
export type DatasetEntityType = Omit<DatasetSchemaType, 'avatar' | 'createTime'> & {
  avatar?: string;
  createTime?: Date;
};

/* ===== Collection ===== */
export const DatasetCollectionTrainingPausedStatusSchema = strictEnum(
  ['paused_unpaid', 'paused_capacity'] as const,
  {
    reason: '集合额度暂停状态参与训练暂停与恢复状态机及持久层约束，不可静默降级'
  }
);
export type DatasetCollectionTrainingPausedStatus = z.infer<
  typeof DatasetCollectionTrainingPausedStatusSchema
>;
export const datasetTrainingPausedStatuses = DatasetCollectionTrainingPausedStatusSchema.options;
export const DatasetCollectionTrainingPausedStatusOptionalReadSchema = optionalFallbackEnum(
  DatasetCollectionTrainingPausedStatusSchema.enum
);
export const DatasetCollectionTrainingStatusSchema = strictEnum(
  ['active', ...datasetTrainingPausedStatuses] as const,
  {
    reason: '集合本轮训练持久化状态决定调度与对账状态机，不可静默降级'
  }
);
export type DatasetCollectionTrainingStatus = z.infer<typeof DatasetCollectionTrainingStatusSchema>;

export const DatasetCollectionParseStatusSchema = strictEnum(['active', 'error'], {
  reason: '文档解析状态决定解析队列执行与失败重试状态机，不可静默降级'
});
export type DatasetCollectionParseStatus = z.infer<typeof DatasetCollectionParseStatusSchema>;

export const TrainingModeWriteSchema = strictEnum(TrainingModeEnum, {
  reason: '训练队列运行态与持久层写入必须匹配受支持的训练模式'
});
export const TrainingModeReadSchema = fallbackEnum(TrainingModeEnum);
export type TrainingModeRead = z.infer<typeof TrainingModeReadSchema>;

export const CollectionTrainingStatusReadSchema = fallbackEnum(CollectionTrainingStatusEnum);
export type CollectionTrainingStatusRead = z.infer<typeof CollectionTrainingStatusReadSchema>;

const CollectionTrainingStatusDefaultReadSchema = z
  .preprocess(
    (value) => (value === undefined ? CollectionTrainingStatusEnum.ready : value),
    CollectionTrainingStatusReadSchema
  )
  .meta({
    description: '最慢训练阶段状态',
    override: ({ jsonSchema }) => {
      jsonSchema.type = 'string';
      jsonSchema.enum = Object.values(CollectionTrainingStatusReadSchema.unwrap().enum);
      jsonSchema.default = CollectionTrainingStatusEnum.ready;
    }
  } satisfies ZodOpenApiMetadata);

export const DatasetCollectionTypeWriteSchema = strictEnum(DatasetCollectionTypeEnum, {
  reason: '集合持久化实体与服务端核心分支依赖受支持的集合类型，不可在实体模型静默降级'
});
export const DatasetCollectionTypeReadSchema = fallbackEnum(DatasetCollectionTypeEnum);
export type DatasetCollectionTypeRead = z.infer<typeof DatasetCollectionTypeReadSchema>;

export const DatasetCollectionSyncResultReadSchema = fallbackEnum(DatasetCollectionSyncResultEnum);
export type DatasetCollectionSyncResultRead = z.infer<typeof DatasetCollectionSyncResultReadSchema>;

/** 重训只暂存本轮解析所需的参数，解析成功前保留原文档的有效配置。 */
export const DatasetRetrainSettingsSchema = ChunkSettingsSchema.extend({
  customPdfParse: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

/** 待执行参数原样读取。未知模式和显式 null 必须留给 Worker 校验，不能在读取时降级为缺省模式。 */
export const DatasetRetrainSettingsReadSchema = z.record(z.string(), z.unknown());

/** 文档本轮训练的持久状态，仅供训练消费与对账读取。 */
export const DatasetCollectionTrainingSchema = z.object({
  status: DatasetCollectionTrainingStatusSchema,
  pausedAt: z.date().optional(),
  parse: z
    .object({
      status: DatasetCollectionParseStatusSchema,
      errorMsg: z.string().optional(),
      rawTextS3Key: z.string().min(1).optional(),
      pendingName: z.string().optional(),
      clearBeforePromote: z.boolean().optional(),
      retrainSettings: DatasetRetrainSettingsReadSchema.optional(),
      parseRunId: z.string().min(1).optional(),
      stagedCount: z.number().int().nonnegative().optional(),
      nextPromoteSeq: z.number().int().nonnegative().optional(),
      pendingHashRawText: z.string().optional()
    })
    .optional(),
  usageId: ObjectIdSchema,
  runId: z.string().optional(),
  runningItems: z.record(ObjectIdSchema, TrainingModeWriteSchema).optional(),
  revision: z.int().nonnegative()
});

/** 集合解析任务激活载荷（临时 S3 原文键、待提交标题、原地替换清旧标记），跨 DAL/Service/Worker 共享单一来源。 */
export type DatasetCollectionParsePayload = Pick<
  NonNullable<z.infer<typeof DatasetCollectionTrainingSchema>['parse']>,
  'rawTextS3Key' | 'pendingName' | 'clearBeforePromote'
> & { retrainSettings?: z.infer<typeof DatasetRetrainSettingsSchema> };

export const DatasetCollectionSchema = ChunkSettingsReadSchema.omit({
  trainingType: true
}).extend({
  _id: ObjectIdSchema.meta({ description: '集合 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  parentId: ParentIdSchema.meta({ description: '父级 ID' }),
  name: z.string().meta({ description: '名称' }),
  type: DatasetCollectionTypeWriteSchema.meta({ description: '集合类型' }),
  tags: z
    .array(z.union([z.string(), CollectionTagValueSchema]))
    .optional()
    .meta({ description: '标签。支持混合格式：String(ObjectId) 旧格式 | { tagId, value } 新格式' }),

  createTime: z.coerce.date().meta({ description: '创建时间' }),
  updateTime: z.coerce.date().meta({ description: '更新时间' }),

  forbid: z.boolean().optional().meta({ description: '是否禁用' }),

  inheritPermission: z
    .boolean()
    .optional()
    .meta({ description: '继承权限：true=快照合并父级，false=独立配置' }),

  fileId: z.string().optional().meta({ description: '文件 ID' }),
  chunkImagePrefixId: z.string().optional().meta({
    description: '直接写入分块正文图片的稳定目录标识，由服务端维护，重训时继承',
    example: '68ad85a7463006c963799a06'
  }),
  rawLink: z.string().optional().meta({ description: '原始链接' }),
  externalFileId: z.string().optional().meta({ description: '外部文件 ID' }),
  apiFileId: z.string().optional().meta({ description: 'API 文件 ID' }),
  apiFileParentId: z.string().optional().meta({ description: 'API 文件父级 ID' }),
  syncChildren: z
    .boolean()
    .optional()
    .meta({ description: 'API 集合是否自动同步新增直属子级；缺省兼容存量视为 true' }),
  externalFileUrl: z.string().optional().meta({ description: '外部文件 URL' }),

  rawTextLength: z.number().optional().meta({ description: '原始文本长度' }),
  hashRawText: z.string().optional().meta({ description: '文本哈希' }),
  parseIncomplete: z.boolean().optional().meta({
    description: '正式分块已被部分清旧或部分转正但尚未完整落地；下轮同步必须清旧重跑'
  }),

  metadata: z.record(z.string(), z.any()).optional().meta({ description: '其他元数据' }),

  customPdfParse: z.boolean().optional().meta({ description: '自定义 PDF 解析' }),
  trainingType: DatasetCollectionDataProcessModeOptionalReadSchema.meta({
    description: '训练类型'
  })
});
export type DatasetCollectionSchemaType = z.infer<typeof DatasetCollectionSchema> & {
  training?: z.infer<typeof DatasetCollectionTrainingSchema>;
};

export const DatasetCollectionTagsSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '标签 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  tag: z.string().meta({ description: '标签' }),
  tagType: DatasetCollectionTagTypeDefaultReadSchema,
  options: DatasetCollectionTagOptionsSchema.optional(),
  fromMigration: z.boolean().optional().meta({
    description: '标识该记录是旧标签迁移/旧格式输入创建的 default_tag 承载记录'
  })
});
export type DatasetCollectionTagsSchemaType = z.infer<typeof DatasetCollectionTagsSchema>;

/* ===== Data ===== */
export const DatasetDataIndexTypeWriteSchema = strictEnum(DatasetDataIndexTypeEnum, {
  reason: '向量索引写入与存储对账迁移必须校验受支持的索引类型，避免未知类型被当作文本重算'
});
export const DatasetDataIndexTypeReadSchema = fallbackEnum(DatasetDataIndexTypeEnum);
export type DatasetDataIndexTypeRead = z.infer<typeof DatasetDataIndexTypeReadSchema>;

export const DatasetDataIndexTypeDefaultReadSchema = z
  .preprocess(
    (value) => (value === undefined || value === null ? DatasetDataIndexTypeEnum.custom : value),
    DatasetDataIndexTypeReadSchema
  )
  .meta({
    description: '索引类型, 外部接口不需要传，都 custom，其他 type 是系统自动生成的',
    override: ({ jsonSchema }) => {
      jsonSchema.type = 'string';
      jsonSchema.enum = Object.values(DatasetDataIndexTypeReadSchema.unwrap().enum);
      jsonSchema.default = DatasetDataIndexTypeEnum.custom;
    }
  } satisfies ZodOpenApiMetadata);

/** 向量索引项严格写与实体契约：缺省 type 默认 custom，显式传入非受支持类型直接校验失败。 */
export const DatasetDataIndexItemSchema = z.object({
  type: DatasetDataIndexTypeWriteSchema.optional()
    .default(DatasetDataIndexTypeEnum.custom)
    .meta({ description: '索引类型, 外部接口不需要传，都 custom，其他 type 是系统自动生成的' }),
  dataId: z
    .string()
    .meta({ description: '向量库里数据 ID（可选），可用于相同索引不重复创建，节省一次向量更新' }),
  text: z.string().meta({
    description: `默认就是索引的文本内容，特殊的：
imageEmbedding - 图片的 objectKey/url`
  })
});
const DatasetDataDraftIndexWriteSchema = DatasetDataIndexItemSchema.omit({
  dataId: true
});
const DatasetDataIndexOptionalWriteSchema = DatasetDataDraftIndexWriteSchema.extend({
  dataId: z.string().optional().meta({
    example: '68ad85a7463006c963799a05',
    description: '向量库里数据 ID（可选），可用于相同索引不重复创建，节省一次向量更新'
  })
});
export type DatasetDataIndexItemType = z.infer<typeof DatasetDataIndexItemSchema>;

/** 向量索引项读契约：仅缺省或 null 沿用历史 custom 默认值，显式未知类型降级为 unknown 供界面只读展示。 */
export const DatasetDataIndexItemReadSchema = DatasetDataIndexItemSchema.extend({
  type: DatasetDataIndexTypeDefaultReadSchema
});
export type DatasetDataIndexItemReadType = z.infer<typeof DatasetDataIndexItemReadSchema>;

export const DatasetDataIndexStatusReadSchema = fallbackEnum(DatasetDataIndexStatusEnum);

/** 持久化索引状态读契约：缺省或 null 沿用历史已完成索引（undefined），显式未知高版本阶段降级为 unknown 触发写保护。 */
export const DatasetDataStoredIndexStatusReadSchema = z
  .preprocess(
    (value) => (value === null ? undefined : value),
    fallbackEnum(DATASET_DATA_STORED_INDEX_STATUS_VALUES).optional()
  )
  .meta({
    description: '索引阶段或历史索引状态，字段缺失表示已完成索引',
    override: ({ jsonSchema }) => {
      jsonSchema.type = 'string';
      jsonSchema.enum = [...DATASET_DATA_STORED_INDEX_STATUS_VALUES];
    }
  } satisfies ZodOpenApiMetadata);

export const DatasetDataFieldSchema = z.object({
  q: z.string().meta({ description: '问题/主文本' }),
  a: z.string().optional().meta({ description: '回答/补充文本' }),
  imageId: z.string().optional().meta({ description: '图片 ID' })
});
export type DatasetDataFieldType = z.infer<typeof DatasetDataFieldSchema>;

export const DatasetDataHistorySchema = DatasetDataFieldSchema.extend({
  updateTime: z.coerce.date().meta({ description: '更新时间' })
});
export type DatasetDataHistoryType = z.infer<typeof DatasetDataHistorySchema>;

export const DatasetDataSchema = DatasetDataFieldSchema.extend({
  _id: ObjectIdSchema.meta({ description: '数据 ID' }),
  userId: ObjectIdSchema.optional().meta({ description: '用户 ID', deprecated: true }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  collectionId: ObjectIdSchema.meta({ description: '集合 ID' }),
  createTime: z.coerce
    .date()
    .optional()
    .meta({ description: '创建时间；历史数据缺失时按 ObjectId 生成时间计算' }),
  chunkIndex: z.int().min(0).meta({ description: '块索引' }),
  updateTime: z.coerce.date().meta({ description: '更新时间' }),
  history: z.array(DatasetDataHistorySchema).optional().meta({ description: '历史版本' }),
  forbid: z.boolean().optional().meta({ description: '是否禁用' }),
  fullTextToken: z.string().meta({ description: '全文 token' }),
  indexes: z.array(DatasetDataIndexItemSchema).meta({ description: '向量索引' }),
  draftIndexes: z.array(DatasetDataDraftIndexWriteSchema).optional(),
  indexStatus: DatasetDataStoredIndexStatusReadSchema,
  indexError: z.boolean().optional(),
  indexErrorMsg: z.string().optional().meta({ description: '索引错误信息' }),
  trainingIndexSize: z.number().optional().meta({ description: '训练阶段索引大小' }),
  synonymVersion: z.number().int().nonnegative().optional().meta({ description: '同义词索引版本' }),
  synonymRebuildingVersion: z
    .number()
    .int()
    .positive()
    .optional()
    .meta({ description: '正在重建的同义词版本' }),
  imageDescMap: z.record(z.string(), z.string()).optional().meta({ description: '图片描述映射' }),
  metadata: z.record(z.string(), z.any()).optional().meta({ description: '自定义元数据' })
});
export type DatasetDataSchemaType = z.infer<typeof DatasetDataSchema>;

/* ===== Training ===== */
export type DatasetTrainingAppendResultType = { insertLen: number; dataIds: string[] };

/** @deprecated 旧 `dataset_trainings` 记录结构，仅供存量迁移和接口兼容投影。 */
export const DatasetTrainingSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '训练 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  collectionId: ObjectIdSchema.meta({ description: '集合 ID' }),
  billId: z.string().meta({ description: '账单 ID' }),
  expireAt: z.coerce.date().meta({ description: '过期时间' }),
  lockTime: z.coerce.date().meta({ description: '锁定时间' }),
  mode: TrainingModeReadSchema.meta({ description: '训练模式' }),
  dataId: ObjectIdSchema.optional().meta({ description: '数据 ID' }),
  q: z.string().meta({ description: '问题/主文本' }),
  a: z.string().meta({ description: '回答/补充文本' }),
  imageId: z.string().optional().meta({ description: '图片 ID' }),
  imageDescMap: z.record(z.string(), z.string()).optional().meta({ description: '图片描述映射' }),
  dataMetadata: z.record(z.string(), z.any()).optional().meta({ description: '自定义元数据' }),
  chunkIndex: z.number().meta({ description: '块索引' }),
  indexSize: z.number().optional().meta({ description: '索引大小' }),
  weight: z.number().meta({ description: '权重' }),
  indexes: z
    .array(DatasetDataIndexItemReadSchema.omit({ dataId: true }))
    .meta({ description: '向量索引' }),
  retryCount: z.number().meta({ description: '重试次数' }),
  errorMsg: z.string().optional().meta({ description: '错误信息' }),

  userId: ObjectIdSchema.optional().meta({ description: '用户 ID', deprecated: true })
});
/** @deprecated 旧 `dataset_trainings` 记录类型，仅供存量迁移和兼容代码。 */
export type DatasetTrainingSchemaType = z.infer<typeof DatasetTrainingSchema>;

export const CollectionWithDatasetSchema = DatasetCollectionSchema.extend({
  dataset: DatasetSchema
});
export type CollectionWithDatasetType = z.infer<typeof CollectionWithDatasetSchema>;

/** 后端集合与持久化知识库实体组合视图（保留 `dataset.avatar`/`createTime` 可选原语义）。 */
export type CollectionWithDatasetEntityType = DatasetCollectionSchemaType & {
  dataset: DatasetEntityType;
};

export const CollectionTrainingStatusSchema = z.object({
  trainingAmount: z.number().optional().default(0).meta({ description: '剩余训练数量' }),
  activeTrainingAmount: z
    .number()
    .optional()
    .default(0)
    .meta({ description: '仍会继续处理的训练数量' }),
  finalErrorAmount: z.number().optional().default(0).meta({ description: '最终/阻塞异常训练数量' }),
  hasError: z.boolean().optional().default(false).meta({ description: '是否存在最终/阻塞异常' }),
  slowestTrainingMode: TrainingModeReadSchema.optional().meta({ description: '最慢训练阶段' }),
  slowestTrainingStatus: CollectionTrainingStatusDefaultReadSchema,
  pausedStatus: DatasetCollectionTrainingPausedStatusOptionalReadSchema.meta({
    description: '集合因团队额度不足暂停的原因（积分不足或知识库容量不足）'
  })
});
export type CollectionTrainingStatusType = z.infer<typeof CollectionTrainingStatusSchema>;

/* ====== service type ===== */

/* ================= dataset ===================== */
export const DatasetSimpleItemSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '数据集 ID' }),
  avatar: DatasetSchema.shape.avatar,
  name: z.string().meta({ description: '名称' }),
  vectorModel: EmbeddingModelDataSchema.meta({ description: '向量模型' })
});
export type DatasetSimpleItemType = z.infer<typeof DatasetSimpleItemSchema>;
export const DatasetListItemSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '数据集 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  avatar: DatasetSchema.shape.avatar,
  createTime: z.coerce.date().meta({ description: '创建时间' }),
  updateTime: z.coerce.date().meta({ description: '更新时间' }),
  name: z.string().meta({ description: '名称' }),
  intro: z.string().meta({ description: '简介' }),
  type: DatasetTypeReadSchema.meta({ description: '数据集类型' }),
  permission: PermissionSchema,
  appCount: IntSchema.optional().meta({
    description: '被正式应用引用的数量，开启引用统计时仅非文件夹资源的 Owner 返回',
    example: 0
  }),
  fileCount: IntSchema.optional().meta({
    description:
      '知识库所有层级的非目录集合数量，不按文件权限过滤；仅 listV2 请求 withFileCount 时返回，folder 类型不返回',
    example: 0
  }),
  vectorModel: EmbeddingModelDataSchema.optional().meta({
    description: '向量模型；目录或模型已删除时为空，已停用模型仍返回展示数据'
  }),
  inheritPermission: z.boolean().meta({ description: '继承权限' }),
  private: z.boolean().optional().meta({ description: '是否私有' }),
  folderAccessMode: FolderAccessModeSchema.optional().meta({
    example: 'navigate',
    description: '文件夹访问方式；navigate 仅允许浏览可读后代，不授予真实读取权限'
  }),
  externalDatasetPluginName: z
    .string()
    .optional()
    .meta({ description: '外部知识库关联插件展示名称（如 Dify 知识库）' }),
  externalDatasetPluginAvatar: z
    .string()
    .optional()
    .meta({ description: '外部知识库关联插件图标' }),
  sourceMember: SourceMemberSchema.optional().meta({ description: '来源成员' })
});
export type DatasetListItemType = z.infer<typeof DatasetListItemSchema>;

export const DatasetItemSchema = DatasetSchema.omit({
  // 详情不展示创建时间，避免历史记录尚未补齐该字段时阻断详情读取；列表使用独立 Schema。
  // 路径元数据只用于服务端目录索引，不作为客户端数据返回。
  ancestorIds: true,
  createTime: true,
  vectorModel: true,
  agentModel: true,
  vlmModel: true
}).extend({
  type: DatasetTypeReadSchema.meta({ description: '数据集类型' }),
  status: DatasetStatusReadSchema.meta({ description: '状态' }),
  hasTrainingTask: z.boolean().meta({
    description: '是否存在普通训练任务或待处理、处理中、失败的索引/同义词重建数据',
    example: false
  }),
  errorMsg: z.string().optional().meta({ description: '错误信息' }),
  permissionSyncStatus: DatasetStatusReadSchema.optional().meta({
    description: '外部文件权限同步状态；仅在 permissionSync 开启时返回'
  }),
  permissionSyncErrorMsg: z.string().optional().meta({ description: '外部文件权限同步失败信息' }),
  vectorModel: EmbeddingModelDataSchema.optional().meta({
    description: '向量模型；模型已删除时为空，已停用模型仍返回展示数据'
  }),
  agentModel: LLMModelDataSchema.optional().meta({
    description: 'AI 模型；模型已删除时为空，已停用模型仍返回展示数据'
  }),
  vlmModel: LLMModelDataSchema.optional().meta({ description: '视觉语言模型' }),
  audioModel: LLMModelDataSchema.optional().meta({ description: '音频理解模型' }),
  videoModel: LLMModelDataSchema.optional().meta({ description: '视频理解模型' }),
  externalDatasetMeta: ExternalDatasetRuntimeMetaSchema.optional().meta({
    description: '第三方知识库关联插件的实时可用状态与能力声明'
  }),
  permission: PermissionSchema
});
export type DatasetItemType = z.infer<typeof DatasetItemSchema>;

/* ================= tag ===================== */
export const DatasetTagSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '标签 ID' }),
  tag: z.string().meta({ description: '标签' }),
  tagType: DatasetCollectionTagTypeDefaultReadSchema,
  options: DatasetCollectionTagOptionsSchema.optional(),
  fromMigration: z.boolean().optional().meta({
    description: '是否为旧标签数据的系统承载定义'
  })
});
export type DatasetTagType = z.infer<typeof DatasetTagSchema>;

export const TagUsageSchema = z.object({
  tagId: z.string().meta({ description: '标签 ID' }),
  collections: z.array(z.string()).meta({ description: '集合 ID' })
});
export type TagUsageType = z.infer<typeof TagUsageSchema>;

/* ================= collection ===================== */
export const DatasetCollectionItemSchema = CollectionWithDatasetSchema.extend({
  type: DatasetCollectionTypeReadSchema.meta({ description: '集合类型' }),
  dataset: DatasetSchema.extend({
    type: DatasetTypeReadSchema.meta({ description: '数据集类型' })
  }),
  // 详情接口的 tags 由 collectionTagsToTagLabel 解析为标签名格式（string | { tag, value }），区别于存储格式（string | { tagId, value }）
  tags: z
    .array(CollectionTagLabelSchema)
    .optional()
    .meta({ description: '标签。string 为标签名；新格式为 { tag, value }' }),
  sourceName: z.string().meta({ description: '来源名称' }),
  sourceId: z.string().optional().meta({ description: '来源 ID' }),
  file: z
    .object({
      filename: z.string().optional().meta({ description: '文件名' }),
      contentLength: z.number().optional().meta({ description: '文件长度' })
    })
    .optional()
    .meta({ description: '文件信息' }),
  permission: PermissionSchema,
  indexAmount: z.number().meta({ description: '索引数量' }),
  errorCount: z.number().optional().meta({ description: '错误数量' })
}).merge(CollectionTrainingStatusSchema);
export type DatasetCollectionItemType = z.infer<typeof DatasetCollectionItemSchema>;

/* ================= data ===================== */
export const DatasetDataItemSchema = DatasetDataFieldSchema.extend({
  id: ObjectIdSchema.meta({ description: '数据 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  collectionId: ObjectIdSchema.meta({ description: '集合 ID' }),
  imagePreivewUrl: z.string().optional().meta({ description: '图片预览 URL' }),
  updateTime: z.coerce.date().meta({ description: '更新时间' }),
  sourceName: z.string().meta({ description: '来源名称' }),
  sourceId: z.string().optional().meta({ description: '来源 ID' }),
  chunkIndex: z.number().meta({ description: '块索引' }),
  indexes: z.array(DatasetDataIndexItemReadSchema).meta({ description: '向量索引' }),
  indexStatus: DatasetDataIndexStatusReadSchema.optional().meta({
    description: '索引状态，字段缺失表示已索引的历史数据'
  }),
  indexErrorMsg: z.string().optional().meta({ description: '索引错误信息' }),
  imageDescMap: z.record(z.string(), z.string()).optional().meta({ description: '图片描述映射' }),
  isOwner: z.boolean().meta({ description: '是否为 owner' }),
  metadata: z.record(z.string(), z.any()).optional().meta({ description: '自定义元数据' })
});
export type DatasetDataItemType = z.infer<typeof DatasetDataItemSchema>;

// Update dataset data
export const UpdateDatasetDataPropsSchema = z.object({
  dataId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '数据 ID'
  }),
  q: z.string().meta({
    example: '什么是 FastGPT？',
    description: '问题/主文本'
  }),
  a: z.string().optional().meta({
    example: 'FastGPT 是一个 AI Agent 构建平台',
    description: '回答/补充文本'
  }),
  indexes: z.array(DatasetDataIndexOptionalWriteSchema).optional().meta({
    description: '向量索引列表'
  }),
  imageId: z.string().optional().meta({
    description: '图片 ID'
  }),
  indexPrefix: z.string().optional().meta({
    description: '索引前缀标题'
  }),
  metadata: z.record(z.string(), z.any()).optional().meta({ description: '自定义元数据' })
});
export type UpdateDatasetDataPropsType = z.infer<typeof UpdateDatasetDataPropsSchema>;

// Create dataset data
export const CreateDatasetDataPropsSchema = z.object({
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  collectionId: ObjectIdSchema.meta({ description: '集合 ID' }),
  chunkIndex: z.int().min(0).optional().meta({ description: '块索引' }),
  q: z.string().meta({ description: '问题/主文本' }),
  a: z.string().optional().meta({ description: '回答/补充文本' }),
  imageId: z.string().optional().meta({ description: '图片 ID' }),
  indexes: z.array(DatasetDataDraftIndexWriteSchema).optional().meta({
    description: '向量索引列表'
  }),
  indexPrefix: z.string().optional().meta({ description: '索引前缀标题' }),
  metadata: z.record(z.string(), z.any()).optional().meta({ description: '自定义元数据' })
});
export type CreateDatasetDataPropsType = z.infer<typeof CreateDatasetDataPropsSchema>;

/* --------------- file ---------------------- */
export const DatasetFileSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '文件 ID' }),
  length: z.number().meta({ description: '文件长度' }),
  chunkSize: z.number().meta({ description: '块大小' }),
  uploadDate: z.coerce.date().meta({ description: '上传时间' }),
  filename: z.string().meta({ description: '文件名' }),
  contentType: z.string().meta({ description: '文件类型' }),
  metadata: z
    .object({
      teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
      tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
      uid: z.string().meta({ description: '用户 ID' }),
      encoding: z.string().optional().meta({ description: '编码' })
    })
    .meta({ description: '其他元数据' })
});
export type DatasetFileSchemaType = z.infer<typeof DatasetFileSchema>;

export const DatasetDataMediaMetaSchema = z.object({
  startSeconds: z.number().nonnegative().meta({ description: '媒体片段起始秒数' }),
  endSeconds: z.number().nonnegative().meta({ description: '媒体片段结束秒数' }),
  title: z.string().optional().meta({ description: '章节标题' })
});
export type DatasetDataMediaMetaType = z.infer<typeof DatasetDataMediaMetaSchema>;

/* ============= search =============== */
export const DatasetSearchModeWriteSchema = strictEnum(DatasetSearchModeEnum, {
  reason: '知识库检索模式入参决定召回链路与自动重排策略，非法值须返回 400'
});
export const DatasetSearchModeReadSchema = fallbackEnum(DatasetSearchModeEnum);

export const SearchScoreTypeReadSchema = fallbackEnum(SearchScoreTypeEnum);
export type SearchScoreTypeRead = z.infer<typeof SearchScoreTypeReadSchema>;

const SearchScoreItemSchema = z.object({
  type: SearchScoreTypeReadSchema.meta({ description: '评分类型' }),
  value: z.number().meta({ description: '评分值' }),
  index: z.number().meta({ description: '索引' })
});

export const SearchDataResponseItemSchema = DatasetDataItemSchema.omit({
  teamId: true,
  indexes: true,
  isOwner: true,
  metadata: true
})
  .extend({
    id: z
      .string()
      .min(1)
      .meta({ description: '数据 ID（原生知识库为 ObjectId，外部知识库为远端分块 ID）' }),
    collectionId: z
      .string()
      .min(1)
      .meta({ description: '集合 ID（原生知识库为 ObjectId，外部知识库为虚拟来源标识）' }),
    collectionType: optionalFallbackEnum(DatasetCollectionTypeEnum).meta({
      description: '集合类型'
    }),
    score: z.array(SearchScoreItemSchema).meta({ description: '评分列表' }),
    metadata: z.record(z.string(), z.any()).optional().meta({ description: '自定义元数据' }),
    // 重排前的召回序列位置（0 起步），供调用方对比召回与重排；未参与文本召回的条目不写入。
    retrievalRank: z.number().optional().meta({ description: '检索排名' }),
    synonymMappings: z
      .record(z.string(), z.string())
      .optional()
      .meta({ description: '分块或用户问题中出现的原词到标准词映射' }),
    sourceUrl: z.string().optional().meta({ description: '外部知识库原文链接（安全 http/https）' }),
    isExternalDataset: z
      .boolean()
      .optional()
      .meta({ description: '是否来自第三方只读知识库（本地无分块记录）' }),
    remoteDocumentId: z
      .string()
      .optional()
      .meta({ description: '外部知识库远端文档 ID（用于服务端按需代理拉取原文）' }),
    canReadExternalSource: z
      .boolean()
      .optional()
      .meta({ description: '外部知识库引用是否支持服务端按需拉取原文' }),
    canReadExternalChunk: z
      .boolean()
      .optional()
      .meta({ description: '外部知识库引用是否支持按需透传读取单个分块正文' }),
    canDownloadExternalSource: z
      .boolean()
      .optional()
      .meta({ description: '外部知识库引用是否支持服务端代理下载原始文件' }),
    externalDatasetPluginName: z
      .any()
      .optional()
      .meta({ description: '外部知识库所属插件多语言名称（仅展示）' })
  })
  .meta({ description: '搜索数据响应项' });
export type SearchDataResponseItemType = z.infer<typeof SearchDataResponseItemSchema>;

/** 服务端内部检索结果类型：仅在召回落库与服务端 `quoteAuth` 校验阶段携带目标身份指纹，严禁进入公开出站 DTO。 */
export type InternalSearchDataResponseItemType = SearchDataResponseItemType & {
  externalTargetFingerprint?: string;
};

/** 引用快照评分契约：兼容现行结构化评分数组与历史标量数值评分。 */
export const SearchDataResponseQuoteScoreSchema = z
  .union([z.array(SearchScoreItemSchema), z.number()])
  .meta({ description: '评分列表（兼容历史数值评分）' });
export type SearchDataResponseQuoteScoreType = z.infer<typeof SearchDataResponseQuoteScoreSchema>;

export const SearchDataResponseQuoteItemSchema = SearchDataResponseItemSchema.pick({
  id: true,
  chunkIndex: true,
  datasetId: true,
  collectionId: true,
  collectionType: true,
  sourceId: true,
  sourceName: true,
  sourceUrl: true,
  isExternalDataset: true,
  remoteDocumentId: true,
  canReadExternalSource: true,
  canReadExternalChunk: true,
  canDownloadExternalSource: true,
  externalDatasetPluginName: true,
  retrievalRank: true
})
  .extend({
    q: z
      .string()
      .optional()
      .meta({ description: '历史快照或内存调试模式下的分块正文（新写入外部知识库不持久化正文）' }),
    metadata: DatasetDataMediaMetaSchema.partial()
      .catchall(z.any())
      .optional()
      .meta({ description: '引用扩展元数据（音视频片段时间轴或外部知识库扩展元数据）' }),
    score: SearchDataResponseQuoteScoreSchema
  })
  .meta({ description: '搜索数据引用响应项（精简）' });
export type SearchDataResponseQuoteItemType = z.infer<typeof SearchDataResponseQuoteItemSchema>;

export type InternalSearchDataResponseQuoteItemType = SearchDataResponseQuoteItemType & {
  externalTargetFingerprint?: string;
};

/** 聊天引用完整快照契约：保留正文与详情字段，同时兼容历史缺失 updateTime 与标量数值评分。 */
export const SearchDataResponseFullQuoteItemSchema = SearchDataResponseItemSchema.extend({
  updateTime: DatasetDataItemSchema.shape.updateTime.optional(),
  score: SearchDataResponseQuoteScoreSchema
}).meta({ description: '搜索数据响应项' });
export type SearchDataResponseFullQuoteItemType = z.infer<
  typeof SearchDataResponseFullQuoteItemSchema
>;

export const SearchDataResponseQuoteListItemSchema = z.union([
  SearchDataResponseFullQuoteItemSchema,
  SearchDataResponseQuoteItemSchema
]);
export type SearchDataResponseQuoteListItemType = z.infer<
  typeof SearchDataResponseQuoteListItemSchema
>;

export const DatasetCiteItemSchema = z
  .object({
    _id: ObjectIdSchema.meta({ description: '数据 ID' }),
    q: z.string().meta({ description: '问题/主文本' }),
    a: z.string().optional().meta({ description: '回答/补充文本' }),
    imagePreivewUrl: z.string().optional().meta({ description: '图片预览 URL' }),
    metadata: DatasetDataMediaMetaSchema.optional().meta({
      description: '音视频片段时间轴元数据'
    }),
    history: DatasetDataSchema.shape.history.optional(),
    updateTime: DatasetDataSchema.shape.updateTime,
    index: DatasetDataSchema.shape.chunkIndex,
    updated: z.boolean().optional().meta({ description: '是否已更新' })
  })
  .meta({
    description: '知识库引用数据列表'
  });
export type DatasetCiteItemType = z.infer<typeof DatasetCiteItemSchema>;
