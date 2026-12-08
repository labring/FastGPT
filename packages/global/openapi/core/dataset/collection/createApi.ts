import z from 'zod';
import { ChunkSettingsSchema, CollectionTagLabelSchema } from '../../../../core/dataset/type';
import {
  InheritPermissionInputSchema,
  InheritPermissionSchema,
  type WithOptionalInheritPermission
} from '../../../../support/permission/inheritPermission';
import { DatasetCollectionTypeEnum } from '../../../../core/dataset/constants';
import { ParentIdSchema } from '../../../../common/parentFolder/type';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { APIFileItemSchema } from '../../../../core/dataset/apiDataset/type';
import { BoolSchema } from '../../../../common/zod';
import { strictEnum } from '../../../../common/zod/enum';
import { EntityIdStringSchema } from '../../../../common/string/entityId';

/* ============================================================================
 * 公共基础 Schema
 * ============================================================================ */

// 集合创建端点的接口视角补充：独立态创建还要求所属 dataset 已启用文件级权限。
const CreateCollectionInheritPermissionSchema = InheritPermissionInputSchema.meta({
  description:
    '是否继承父级权限（默认 true），仅对文件夹（type=folder）生效，仅供 sangfor 使用（FastGPT UI 未使用）：true = 继承父级（根 folder 继承 dataset）；false = 独立创建，仅写 owner 权限快照、不合并父级权限，父级后续权限变更也不再传播到该节点；传 false 时所属知识库必须已启用文件级权限，否则返回 collectionPermissionDisabled'
});

// 集合存储数据基础 Schema（扩展自 ChunkSettings）
const DatasetCollectionStoreDataSchema = ChunkSettingsSchema.extend({
  parentId: ParentIdSchema.optional().meta({ description: '父级目录 ID' }),
  metadata: z.record(z.string(), z.any()).optional().meta({ description: '元数据' }),
  customPdfParse: z.boolean().optional().meta({ description: '自定义 PDF 解析' }),
  inheritPermission: InheritPermissionSchema
});

const CollectionTagsInputSchema = z.array(CollectionTagLabelSchema).optional().meta({
  description:
    '标签列表。字符串元素为旧格式标签名（按名称归并到 default_tag array 标签）；对象元素为 { tag: 标签名, value: 标签值 }，按标签名解析'
});

// API 创建集合通用基础 Schema
export const ApiCreateCollectionBaseSchema = DatasetCollectionStoreDataSchema.extend({
  datasetId: z.string().meta({ description: '数据集 ID' }),
  tags: CollectionTagsInputSchema
});
export type ApiCreateDatasetCollectionParams = z.infer<typeof ApiCreateCollectionBaseSchema>;

// 请求面基类：集合创建里只有文件夹接受 inheritPermission，其余入口（fileId/link/text/图片/API 数据集等）
// 一律不声明该字段，调用方传了也会被 Zod 静默 strip 掉。与 ApiCreateCollectionBaseSchema 分开的原因是
// 后者同时是 service 入参类型（ApiCreateDatasetCollectionParams）的来源，必须保留该字段。
const ApiCreateCollectionRequestBaseSchema = ApiCreateCollectionBaseSchema.omit({
  inheritPermission: true
});

// 集合创建带数据返回的 Response Schema（collectionId + insertResults）
export const CreateCollectionWithResultResponseSchema = z.object({
  collectionId: ObjectIdSchema.meta({ description: '新创建的集合 ID' }),
  results: z
    .object({
      insertLen: z.number().meta({
        example: 10,
        description: '成功插入的数据条数'
      })
    })
    .meta({ description: '数据插入结果' })
});
export type CreateCollectionWithResultResponseType = z.infer<
  typeof CreateCollectionWithResultResponseSchema
>;

// 异步创建集合 Response Schema（仅返回集合 ID，不返回同步写入长度）
export const CreateAsyncCollectionResponseSchema = z.object({
  collectionId: ObjectIdSchema.meta({ description: '新创建的集合 ID' })
});
export type CreateAsyncCollectionResponseType = z.infer<typeof CreateAsyncCollectionResponseSchema>;

/* ============================================================================
 * API: 创建集合（通用）
 * Route: POST /core/dataset/collection/create
 * ============================================================================ */
export const CreateCollectionBodySchema = z.object({
  datasetId: z.string().meta({ description: '数据集 ID' }),
  parentId: ParentIdSchema.optional().meta({ description: '父级目录 ID' }),
  name: z.string().meta({ description: '集合名称' }),
  type: strictEnum([DatasetCollectionTypeEnum.folder, DatasetCollectionTypeEnum.virtual] as const, {
    reason: '通用集合创建接口仅允许创建文件夹或手动集合，非法类型须返回 400'
  }).meta({ description: '集合类型（folder: 文件夹，virtual: 手动集合）' }),
  tags: CollectionTagsInputSchema,
  inheritPermission: CreateCollectionInheritPermissionSchema
});
export type CreateCollectionBodyType = WithOptionalInheritPermission<
  z.infer<typeof CreateCollectionBodySchema>
>;

export const CreateCollectionResponseSchema = ObjectIdSchema.meta({
  description: '新创建的集合 ID'
});
export type CreateCollectionResponseType = z.infer<typeof CreateCollectionResponseSchema>;

/* ============================================================================
 * API: 重新训练集合
 * Route: POST /core/dataset/collection/create/reTrainingCollection
 * ============================================================================ */
// 重训保留原集合及其权限，不接受客户端变更继承关系。
export const ReTrainingCollectionBodySchema = DatasetCollectionStoreDataSchema.omit({
  inheritPermission: true
}).extend({
  collectionId: z.string().meta({ description: '需要重新训练的集合 ID' })
});
export type ReTrainingCollectionBodyType = z.infer<typeof ReTrainingCollectionBodySchema>;

export const ReTrainingCollectionResponseSchema = z.object({
  collectionId: ObjectIdSchema.meta({ description: '原集合 ID' })
});
export type ReTrainingCollectionResponseType = z.infer<typeof ReTrainingCollectionResponseSchema>;

/* ============================================================================
 * API: 通过文件 ID 创建集合
 * Route: POST /core/dataset/collection/create/fileId
 * ============================================================================ */
export const CreateCollectionByFileIdBodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  fileId: z.string().meta({ description: 'S3 文件对象键（必须是 dataset 路径下的文件）' }),
  customPdfParse: z.boolean().optional().meta({ description: '自定义 PDF 解析' })
});
export type CreateCollectionByFileIdBodyType = z.infer<typeof CreateCollectionByFileIdBodySchema>;

/* ============================================================================
 * API: 通过音视频文件 ID 创建媒体集合
 * Route: POST /core/dataset/collection/create/media
 * ============================================================================ */
export const CreateMediaCollectionByFileIdBodySchema = z.object({
  datasetId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a01',
    description: '数据集 ID'
  }),
  parentId: ParentIdSchema.optional().meta({
    example: '68ad85a7463006c963799a02',
    description: '父级目录 ID'
  }),
  fileId: z.string().min(1).meta({
    example: 'dataset/68ad85a7463006c963799a01/product-demo.mp4',
    description: 'S3 音视频对象键（由同知识库预签名接口返回，须位于 dataset/<datasetId>/ 路径下）'
  }),
  type: strictEnum([DatasetCollectionTypeEnum.audio, DatasetCollectionTypeEnum.video], {
    reason: '创建媒体集合写路径严格限定 audio/video'
  }).meta({
    example: DatasetCollectionTypeEnum.video,
    description: '媒体集合类型（audio: 音频数据集，video: 视频数据集）'
  }),
  tags: CollectionTagsInputSchema
});
export type CreateMediaCollectionByFileIdBodyType = z.infer<
  typeof CreateMediaCollectionByFileIdBodySchema
>;

/* ============================================================================
 * API: 上传本地文件创建集合
 * Route: POST /core/dataset/collection/create/localFile
 * Content-Type: multipart/form-data
 * ============================================================================ */
export const CreateCollectionByLocalFileBodySchema = ApiCreateCollectionRequestBaseSchema;
export type CreateCollectionByLocalFileBodyType = z.infer<
  typeof CreateCollectionByLocalFileBodySchema
>;

// OpenAPI 文档专用：描述 multipart/form-data 的实际结构
// file 字段为二进制文件；data 字段为 JSON 序列化的对象（encoding: application/json）
export const CreateCollectionByLocalFileFormSchema = z.object({
  file: z.string().meta({ format: 'binary', description: '上传的文件（二进制）' }),
  data: CreateCollectionByLocalFileBodySchema.meta({
    description: '集合参数（JSON 序列化后传入）'
  })
});

/* ============================================================================
 * API: 通过链接创建集合
 * Route: POST /core/dataset/collection/create/link
 * ============================================================================ */
export const CreateLinkCollectionBodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  link: z.string().url().meta({ description: '链接 URL' })
});
export type CreateLinkCollectionBodyType = z.infer<typeof CreateLinkCollectionBodySchema>;

/* ============================================================================
 * API: 通过文本创建集合
 * Route: POST /core/dataset/collection/create/text
 * ============================================================================ */
export const CreateTextCollectionBodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  name: z.string().meta({ description: '集合名称' }),
  text: z.string().meta({ description: '文本内容' })
});
export type CreateTextCollectionBodyType = z.infer<typeof CreateTextCollectionBodySchema>;

/* ============================================================================
 * API: 通过 API 数据集创建集合（V1）
 * Route: POST /core/dataset/collection/create/apiCollection
 * ============================================================================ */
export const CreateApiCollectionBodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  name: z.string().meta({ description: '集合名称' }),
  apiFileId: z.string().meta({ description: 'API 文件 ID' })
});
export type CreateApiCollectionBodyType = z.infer<typeof CreateApiCollectionBodySchema>;

/* ============================================================================
 * API: 通过 API 数据集创建集合（V2，支持批量/文件夹）
 * Route: POST /core/dataset/collection/create/apiCollectionV2
 * ============================================================================ */
export const CreateApiCollectionV2BodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  // 覆盖基础 schema 的描述：api 文件库的落位一律由 server 层级推导（本地树镜像 server 树），
  // 该字段服务端不读，仅为兼容保留
  parentId: ParentIdSchema.optional().meta({
    deprecated: true,
    description: '已忽略：api 文件库的层级以 server 文件树为准，导入时所处目录不影响落位'
  }),
  syncAll: BoolSchema.optional().meta({
    description:
      '是否开启整库全量同步（导入远端全部文件及后续新增内容，并恢复库内已暂停同步的子目录）'
  }),
  apiFiles: z.array(APIFileItemSchema).optional().default([]).meta({
    description:
      'API 文件列表（支持文件夹递归导入）；syncAll=true 时可为空数组。服务端会重新校验远端结构与时间，客户端传入的 updateTime/createTime 不作为同步依据'
  }),
  ancestorPaths: z
    .record(z.string(), z.array(z.string().min(1)))
    .optional()
    .meta({
      description:
        '深层选中节点的远端祖先目录 ID 链（按根到直接父级排序），key 为选中节点 id；服务端会自顶向下通过 listFiles 校验后自动补建 syncChildren=false 的祖先目录'
    })
});
export type CreateApiCollectionV2BodyType = z.infer<typeof CreateApiCollectionV2BodySchema>;

// 创建结果计数：folder 与 file 均按 1 计；幂等跳过与仅做层级校正的节点不计入任一字段
export const CreateApiCollectionV2ResponseSchema = z.object({
  successCount: z.number().meta({ description: '本次新建的 collection 数' }),
  failedCount: z.number().meta({ description: '写入失败或被级联跳过的节点数' })
});
export type CreateApiCollectionV2ResponseType = z.infer<typeof CreateApiCollectionV2ResponseSchema>;

/* ============================================================================
 * API: 上传图片集创建集合
 * Route: POST /core/dataset/collection/create/images
 * Content-Type: multipart/form-data
 * ============================================================================ */
export const CreateImageCollectionBodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  collectionName: z.string().trim().min(1).meta({ description: '集合名称' })
});
export type ImageCreateDatasetCollectionParams = z.infer<typeof CreateImageCollectionBodySchema>;

// OpenAPI 文档专用：实际 data 字段的内容结构
export const CreateImageCollectionDataSchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '数据集 ID' }),
  parentId: ParentIdSchema.optional().meta({ description: '父级目录 ID' }),
  collectionName: z.string().trim().min(1).meta({ description: '集合名称' }),
  tags: CollectionTagsInputSchema
});
export type CreateImageCollectionDataType = z.infer<typeof CreateImageCollectionDataSchema>;
// handler 内 parse 用
export const CreateImageCollectionFormSchema = CreateImageCollectionDataSchema;
export type CreateImageCollectionFormType = z.infer<typeof CreateImageCollectionFormSchema>;

// OpenAPI 文档专用：描述 multipart/form-data 的实际结构（多文件）
export const CreateImageCollectionMultipartSchema = z.object({
  file: z
    .array(z.string().meta({ format: 'binary' }))
    .meta({ description: '上传的图片文件列表（二进制，多选）' }),
  data: CreateImageCollectionDataSchema.meta({
    description: '集合参数（JSON 序列化后传入）'
  })
});

/* ============================================================================
 * API: 导入备份 CSV 或 Excel 文件创建集合（V1 同步，已弃用；V2 异步）
 * Route: POST /core/dataset/collection/create/backup
 * Route: POST /core/dataset/collection/create/backupV2
 * Content-Type: multipart/form-data
 * ============================================================================ */
// handler 内 parse 用
export const CreateBackupCollectionFormSchema = z.object({
  datasetId: z.string().meta({ description: '数据集 ID' }),
  parentId: ParentIdSchema.optional().meta({ description: '父级目录 ID' }),
  tags: CollectionTagsInputSchema
});
export type CreateBackupCollectionFormType = z.infer<typeof CreateBackupCollectionFormSchema>;

// OpenAPI 文档专用
export const CreateBackupCollectionMultipartSchema = z.object({
  file: z.string().meta({
    format: 'binary',
    description:
      '备份 CSV 或 Excel 文件（表头由 q、a、index、metadata 组成，q/a/metadata 各一列，index 可多列且顺序任意，metadata 单元格为 JSON object；Excel 仅支持单工作表且不能包含合并单元格；兼容旧版 q、a、indexes 表头）'
  }),
  data: CreateBackupCollectionFormSchema.meta({ description: '集合参数（JSON 序列化后传入）' })
});

/* ============================================================================
 * API: 导入模板 CSV 或 Excel 文件创建集合（V1 同步，已弃用；V2 异步）
 * Route: POST /core/dataset/collection/create/template
 * Route: POST /core/dataset/collection/create/templateV2
 * Content-Type: multipart/form-data
 * ============================================================================ */
// handler 内 parse 用
export const CreateTemplateCollectionFormSchema = z.object({
  datasetId: z.string().meta({ description: '数据集 ID' }),
  parentId: ParentIdSchema.optional().meta({ description: '父级目录 ID' }),
  tags: CollectionTagsInputSchema,
  autoIndexes: BoolSchema.optional().meta({
    description: '模板 FAQ 导入是否生成自动索引（需 pro 服务支持）'
  })
});
export type CreateTemplateCollectionFormType = z.infer<typeof CreateTemplateCollectionFormSchema>;

// OpenAPI 文档专用
export const CreateTemplateCollectionMultipartSchema = z.object({
  file: z.string().meta({
    format: 'binary',
    description:
      '模板 CSV 或 Excel 文件，multipart filename 使用原始 UTF-8 文件名（表头由 q、a、index、metadata 组成，q/a/metadata 各一列，index 可多列且顺序任意，metadata 单元格为 JSON object；Excel 仅支持单工作表且不能包含合并单元格；兼容旧版 q、a、indexes 表头）'
  }),
  data: CreateTemplateCollectionFormSchema.meta({ description: '集合参数（JSON 序列化后传入）' })
});

/* ============================================================================
 * API: 通过外部文件 URL 创建集合（已废弃）
 * Route: POST /proApi/core/dataset/collection/create/externalFileUrl
 * ============================================================================ */
export const CreateExternalFileCollectionBodySchema = ApiCreateCollectionRequestBaseSchema.extend({
  externalFileId: z.string().optional().meta({ description: '外部文件 ID' }),
  externalFileUrl: z.string().meta({ description: '外部文件 URL' }),
  filename: z.string().optional().meta({ description: '文件名' })
});
export type ExternalFileCreateDatasetCollectionParams = z.infer<
  typeof CreateExternalFileCollectionBodySchema
>;

/* ============================================================================
 * CSV 表格集合入参
 * ============================================================================ */
export const CsvTableCreateCollectionBodySchema = z.object({
  datasetId: z.string().meta({ description: '数据集 ID' }),
  parentId: ParentIdSchema.optional().meta({ description: '父级目录 ID' }),
  fileId: z.string().meta({ description: '文件 ID' })
});
export type CsvTableCreateDatasetCollectionParams = z.infer<
  typeof CsvTableCreateCollectionBodySchema
>;
