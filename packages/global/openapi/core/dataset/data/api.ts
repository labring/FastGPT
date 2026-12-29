import { ChatIdSchema } from '../../../../core/chat/schema';
import z from 'zod';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import {
  DatasetCollectionDataProcessModeWriteSchema,
  DatasetCollectionSchema,
  DatasetCollectionTypeReadSchema,
  DatasetDataIndexItemReadSchema,
  DatasetDataIndexItemSchema,
  DatasetDataIndexStatusReadSchema,
  DatasetDataItemSchema,
  DatasetDataMediaMetaSchema,
  UpdateDatasetDataPropsSchema
} from '../../../../core/dataset/type';
import { createPaginationSchema, PaginationResponseSchema } from '../../../api';
import {
  createOptionalOutLinkChatTargetInputSchema,
  transformOptionalChatAuthTargetInput
} from '../../chat/api';

const PushDataChunkSchema = z.object({
  q: z.string().optional().meta({
    example: '什么是 FastGPT？',
    description:
      '问题/主文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）'
  }),
  a: z.string().optional().meta({
    description:
      '回答/补充文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）'
  }),
  imageId: z.string().optional().meta({
    description: '图片 ID'
  }),
  chunkIndex: z.number().optional().meta({
    example: 0,
    description: '块索引'
  }),
  indexes: z
    .array(DatasetDataIndexItemSchema.omit({ dataId: true }))
    .optional()
    .meta({ description: '额外向量索引' }),
  metadata: z.record(z.string(), z.any()).optional().meta({
    description: '自定义元数据'
  })
});
export type PushDataChunkType = z.infer<typeof PushDataChunkSchema>;

/* ============================================================================
 * API: 获取数据集数据详情
 * Route: GET /api/core/dataset/data/detail
 * ============================================================================ */
export const GetDatasetDataDetailQuerySchema = z.object({
  id: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '数据 ID'
  })
});
export type GetDatasetDataDetailQuery = z.infer<typeof GetDatasetDataDetailQuerySchema>;

/**
 * 原始文件页码字段（1-based 闭区间；无边界 / 老数据为 null）。
 * detail 与 list 两个响应共用，避免契约漂移。
 */
export const DatasetDataPageRangeFieldsSchema = z.object({
  pageStart: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .meta({ example: 2, description: '原始文件起始页码，无值为 null' }),
  pageEnd: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .meta({ example: 3, description: '原始文件结束页码，无值为 null' })
});

export const GetDatasetDataDetailResponseSchema = DatasetDataItemSchema.extend(
  DatasetDataPageRangeFieldsSchema.shape
);
export type GetDatasetDataDetailResponse = z.infer<typeof GetDatasetDataDetailResponseSchema>;

/* ============================================================================
 * API: 更新数据集数据
 * Route: PUT /api/core/dataset/data/update
 * ============================================================================ */
export const UpdateDatasetDataBodySchema = UpdateDatasetDataPropsSchema.omit({
  metadata: true
})
  .extend({
    title: z.string().max(200).optional().meta({
      example: '管理员入口调整',
      description: '音视频分块章节标题（仅媒体集合生效，时间区间不可修改）'
    })
  })
  .meta({
    description:
      '更新分块正文；q/a 中新增的 Base64 图片会转存（每条数据 q+a 最多 3 张内联图，单图解码上限 10MB），已有图片地址保持原样'
  });
export type UpdateDatasetDataBody = z.infer<typeof UpdateDatasetDataBodySchema>;
export const UpdateDatasetDataResponseSchema = z.object({
  q: z.string().optional().meta({
    example: '![image.png](/api/system/file/d/v2-alias-exp-sig.png)',
    description: '展示态问题/主文本，内部 S3 图片会替换为签名访问地址'
  }),
  a: z.string().optional().meta({
    example: 'FastGPT 是一个 AI Agent 构建平台',
    description: '展示态回答/补充文本，内部 S3 图片会替换为签名访问地址'
  }),
  metadata: z
    .record(z.string(), z.any())
    .optional()
    .meta({
      example: { title: '管理员入口调整', startSeconds: 12, endSeconds: 45 },
      description: '更新后的自定义元数据（如音视频章节标题）'
    })
});
export type UpdateDatasetDataResponse = z.infer<typeof UpdateDatasetDataResponseSchema>;

const DatasetDataIndexContentSchema = z.object({
  type: DatasetDataIndexItemSchema.shape.type.meta({
    description: '索引类型'
  }),
  text: z.string().min(1).meta({
    example: 'FastGPT 是一个 AI Agent 构建平台',
    description: '索引文本'
  })
});

/* ============================================================================
 * API: 新增数据索引
 * Route: POST /api/core/dataset/data/index/create
 * ============================================================================ */
export const CreateDatasetDataIndexBodySchema = DatasetDataIndexContentSchema.extend({
  dataId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '数据 ID'
  })
});
export type CreateDatasetDataIndexBody = z.infer<typeof CreateDatasetDataIndexBodySchema>;
export const DatasetDataIndexResponseSchema = z.object({
  index: DatasetDataIndexItemReadSchema
});
export type DatasetDataIndexResponse = z.infer<typeof DatasetDataIndexResponseSchema>;

/* ============================================================================
 * API: 更新数据索引
 * Route: POST /api/core/dataset/data/index/update
 * ============================================================================ */
export const UpdateDatasetDataIndexBodySchema = DatasetDataIndexContentSchema.extend({
  dataId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '数据 ID'
  }),
  indexDataId: z.string().meta({
    example: '68ad85a7463006c963799a09',
    description: '索引对应的 vectorDB ID'
  })
});
export type UpdateDatasetDataIndexBody = z.infer<typeof UpdateDatasetDataIndexBodySchema>;

/* ============================================================================
 * API: 删除数据集数据
 * Route: DELETE /api/core/dataset/data/delete
 * ============================================================================ */
export const DeleteDatasetDataQuerySchema = z.object({
  id: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '数据 ID'
  })
});
export type DeleteDatasetDataQuery = z.infer<typeof DeleteDatasetDataQuerySchema>;

export const DeleteDatasetDataResponseSchema = z.undefined().meta({ description: '删除成功' });
export type DeleteDatasetDataResponse = z.infer<typeof DeleteDatasetDataResponseSchema>;

/* ============================================================================
 * API: 删除数据索引
 * Route: POST /api/core/dataset/data/index/delete
 * ============================================================================ */
export const DeleteDatasetDataIndexBodySchema = z.object({
  dataId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '数据 ID'
  }),
  indexDataId: z.string().meta({
    example: '68ad85a7463006c963799a09',
    description: '索引对应的 vectorDB ID'
  })
});
export type DeleteDatasetDataIndexBody = z.infer<typeof DeleteDatasetDataIndexBodySchema>;

export const DeleteDatasetDataIndexResponseSchema = z.undefined().meta({ description: '删除成功' });
export type DeleteDatasetDataIndexResponse = z.infer<typeof DeleteDatasetDataIndexResponseSchema>;

/* ============================================================================
 * API: 获取引用数据
 * Route: POST /api/core/dataset/data/getQuoteData
 * ============================================================================ */
export const GetQuoteDataBodyRawSchema = createOptionalOutLinkChatTargetInputSchema(
  {
    id: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a05',
      description: '数据 ID'
    }),
    chatId: ChatIdSchema.min(1).optional().meta({
      example: '68ad85a7463006c963799a11',
      description: '对话 ID（对话模式必填）'
    }),
    chatItemDataId: z.string().min(1).optional().meta({
      example: '68ad85a7463006c963799a12',
      description: '对话条目数据 ID（对话模式必填）'
    })
  },
  { requiredIdentityFields: ['chatId', 'chatItemDataId'] }
).refine(
  (d) =>
    (!!d.chatId && !!d.chatItemDataId) ||
    (!d.chatId &&
      !d.appId &&
      !d.skillId &&
      !(d.outLinkAuthData?.shareId || d.outLinkAuthData?.outLinkUid) &&
      !d.chatItemDataId),
  { message: '对话模式下 chatId / chatItemDataId 必须同时提供；个人密钥和登录态还需 appId' }
);
export const GetQuoteDataBodySchema = GetQuoteDataBodyRawSchema.transform(
  transformOptionalChatAuthTargetInput
);
export type GetQuoteDataBody = z.infer<typeof GetQuoteDataBodyRawSchema>;
export type GetQuoteDataRuntimeBody = z.infer<typeof GetQuoteDataBodySchema>;

export const QuoteDataCollectionSchema = z.object({
  _id: DatasetCollectionSchema.shape._id.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  }),
  datasetId: DatasetCollectionSchema.shape.datasetId.meta({
    example: '68ad85a7463006c963799a09',
    description: '数据集 ID'
  }),
  name: DatasetCollectionSchema.shape.name.meta({
    example: 'FastGPT 介绍.md',
    description: '集合名称'
  }),
  type: DatasetCollectionTypeReadSchema.meta({
    example: 'file',
    description: '集合类型'
  }),
  fileId: DatasetCollectionSchema.shape.fileId.meta({
    example: 'dataset/68ad85a7463006c963799a09/file.pdf',
    description:
      '文件 ID（对话鉴权模式下仅在允许下载原文 canDownloadSource 时返回；知识库直调读权限模式下按集合已有字段返回）'
  }),
  rawLink: DatasetCollectionSchema.shape.rawLink.meta({
    example: 'https://doc.fastgpt.cn',
    description:
      '原始链接（对话鉴权模式下仅在允许下载原文 canDownloadSource 时返回；知识库直调读权限模式下按集合已有字段返回）'
  }),
  externalFileId: DatasetCollectionSchema.shape.externalFileId.meta({
    example: 'ext-file-123',
    description:
      '外部文件 ID（对话鉴权模式下仅在允许下载原文 canDownloadSource 时返回；知识库直调读权限模式下按集合已有字段返回）'
  }),
  externalFileUrl: DatasetCollectionSchema.shape.externalFileUrl.meta({
    example: 'https://example.com/files/doc.pdf',
    description:
      '外部文件 URL（对话鉴权模式下仅在允许下载原文 canDownloadSource 时返回；知识库直调读权限模式下按集合已有字段返回）'
  }),
  apiFileId: DatasetCollectionSchema.shape.apiFileId.meta({
    example: 'api-file-123',
    description:
      'API 文件 ID（对话鉴权模式下仅在允许下载原文 canDownloadSource 时返回；知识库直调读权限模式下按集合已有字段返回）'
  })
});
export type QuoteDataCollection = z.infer<typeof QuoteDataCollectionSchema>;

export const GetQuoteDataResponseSchema = z.object({
  q: z.string().meta({
    example: '什么是 FastGPT？',
    description: '问题/主文本'
  }),
  a: z.string().optional().meta({
    example: 'FastGPT 是一个 AI Agent 构建平台',
    description: '回答/补充文本'
  }),
  collection: QuoteDataCollectionSchema.meta({
    description:
      '所属集合最小展示信息（来源字段在对话鉴权模式下受 canDownloadSource 门控，知识库直调读权限模式下按集合已有字段返回）'
  })
});
export type GetQuoteDataResponse = z.infer<typeof GetQuoteDataResponseSchema>;

/* ============================================================================
 * API: 插入单条数据
 * Route: POST /api/core/dataset/data/insertData
 * ============================================================================ */
export const InsertDataBodySchema = PushDataChunkSchema.omit({ q: true }).extend({
  q: z.string().nonempty().meta({
    example: '什么是 FastGPT？',
    description:
      '问题/主文本；内嵌 Base64 图片会转存为所属集合的私有图片对象（每条数据 q+a 最多 3 张，单图解码上限 10MB）'
  }),
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  })
});
export type InsertDataBody = z.infer<typeof InsertDataBodySchema>;

export const InsertDataResponseSchema = z.object({
  dataIds: z.array(ObjectIdSchema).meta({
    example: ['68ad85a7463006c963799a07'],
    description: '实际插入的数据 ID 列表'
  })
});
export type InsertDataResponse = z.infer<typeof InsertDataResponseSchema>;

/* ============================================================================
 * API: 插入图片
 * Route: POST /api/core/dataset/data/insertImages (multipart/form-data)
 * ============================================================================ */
export const InsertImagesBodySchema = z.object({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  }),
  file: z
    .array(z.any())
    .optional()
    .meta({
      description: '图片文件列表，multipart/form-data 上传，每个 item 为 binary 文件',
      items: { type: 'string', format: 'binary' }
    })
});
export type InsertImagesBody = z.infer<typeof InsertImagesBodySchema>;

export const InsertImagesResponseSchema = z.undefined().meta({ description: '插入成功' });
export type InsertImagesResponse = z.infer<typeof InsertImagesResponseSchema>;

/* ============================================================================
 * API: 推送数据到训练队列
 * Route: POST /api/core/dataset/data/pushData
 * ============================================================================ */
export const PushDataBodySchema = z.object({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  }),
  data: z.array(PushDataChunkSchema).max(200).meta({
    description: '数据列表，最多 200 条；q/a 中内嵌 Base64 图片会转存为私有对象，保留传入分块边界'
  }),
  trainingType: DatasetCollectionDataProcessModeWriteSchema.optional().meta({
    description: '训练类型'
  }),
  indexSize: z.number().optional().meta({
    description: '索引大小限制'
  }),
  autoIndexes: z.boolean().optional().meta({
    description: '是否自动生成索引'
  }),
  imageIndex: z.boolean().optional().meta({
    description: '是否生成图片索引'
  }),
  prompt: z.string().optional().meta({
    description: '自定义提示词'
  }),
  // System OpenAPI 已公开此参数，保留以兼容显式传入账单 ID 的调用。
  billId: z.string().optional().meta({
    description: '可选的训练账单 ID；不传时自动创建'
  }),

  trainingMode: DatasetCollectionDataProcessModeWriteSchema.optional().meta({
    description: '训练类型',
    deprecated: true
  })
});
export type PushDataBody = z.infer<typeof PushDataBodySchema>;

export const PushDataResponseSchema = z.object({
  insertLen: z.number().meta({
    example: 10,
    description: '成功插入的数据条数'
  }),
  dataIds: z.array(ObjectIdSchema).meta({
    description: '实际插入的数据 ID 列表'
  })
});
export type PushDataResponseType = z.infer<typeof PushDataResponseSchema>;

/* ============================================================================
 * API: 获取数据列表 V2（推荐）
 * Route: POST /api/core/dataset/data/v2/list
 * ============================================================================ */
export const GetDataListItemSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '数据 ID' }),
  datasetId: ObjectIdSchema.meta({ description: '数据集 ID' }),
  collectionId: ObjectIdSchema.meta({ description: '集合 ID' }),
  createTime: z.coerce.date().meta({
    description: '数据创建时间；历史数据（无 createTime 字段）按 ObjectId 生成时间返回'
  }),
  q: z.string().optional().meta({ description: '问题/主文本' }),
  a: z.string().optional().meta({ description: '回答/补充文本' }),
  imageId: z.string().optional().meta({ description: '图片 ID' }),
  imageSize: z.number().optional().meta({ description: '图片大小（字节）' }),
  imagePreviewUrl: z.string().optional().meta({ description: '图片预览 URL' }),
  chunkIndex: z.number().optional().meta({ description: '块索引' }),
  indexStatus: DatasetDataIndexStatusReadSchema.optional().meta({
    description: '索引状态，字段缺失表示已索引的历史数据'
  }),
  indexErrorMsg: z.string().optional().meta({ description: '索引错误信息' }),
  updated: z.boolean().optional().meta({ description: '是否已更新' }),
  metadata: z
    .record(z.string(), z.any())
    .optional()
    .meta({
      example: { title: '管理员入口调整', startSeconds: 12, endSeconds: 45 },
      description: '自定义元数据'
    }),
  // 按 collection.systemPageInfo 换算出的原始文件页码（1-based 闭区间；跨页为区间；无值为 null）
  ...DatasetDataPageRangeFieldsSchema.shape
});

export const DatasetDataListPageSizeLimit = 30;

export const GetDatasetDataListBodySchema = createPaginationSchema({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  }),
  searchText: z.string().optional().meta({
    example: 'FastGPT',
    description: '搜索关键词，按 q/a 字段模糊匹配'
  })
});
export type GetDatasetDataListBody = z.infer<typeof GetDatasetDataListBodySchema>;

export const GetDatasetDataListResponseSchema = PaginationResponseSchema(GetDataListItemSchema);
export type GetDatasetDataListResponse = z.infer<typeof GetDatasetDataListResponseSchema>;

export const MAX_DATASET_MEDIA_TIMELINE_SEGMENTS = 600;

export const MediaTimelineItemSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '分块数据 ID' }),
  chunkIndex: z.number().int().nonnegative().meta({ description: '分块序号' }),
  metadata: DatasetDataMediaMetaSchema.meta({ description: '音视频片段时间轴元数据' })
});
export type MediaTimelineItemType = z.infer<typeof MediaTimelineItemSchema>;

/* ============================================================================
 * API: 获取音视频集合轻量时间轴
 * Route: POST /api/core/dataset/data/mediaTimeline
 * Method: POST
 * Description: 仅投影分块 ID、序号与音视频时间轴元数据，供播放器绘制全片分段进度条，避免全量翻页拉取正文。
 * Tags: ['DatasetData', 'Read']
 * ============================================================================ */
export const GetDatasetDataMediaTimelineBodySchema = z.object({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  })
});
export type GetDatasetDataMediaTimelineBody = z.infer<typeof GetDatasetDataMediaTimelineBodySchema>;

export const GetDatasetDataMediaTimelineResponseSchema = z.object({
  list: z.array(MediaTimelineItemSchema).meta({
    description: '按分块顺序排列的轻量媒体时间轴列表'
  }),
  total: z.number().int().nonnegative().meta({
    example: 12,
    description: '集合内分块总数'
  }),
  truncated: z.boolean().meta({
    example: false,
    description: '是否超出单次时间轴展示上限（600 段）'
  })
});
export type GetDatasetDataMediaTimelineResponse = z.infer<
  typeof GetDatasetDataMediaTimelineResponseSchema
>;
