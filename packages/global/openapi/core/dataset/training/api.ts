import { z } from 'zod';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { TrainingModeEnum } from '../../../../core/dataset/constants';
import {
  DatasetCollectionTypeReadSchema,
  DatasetItemSchema,
  DatasetTrainingSchema,
  TrainingModeReadSchema
} from '../../../../core/dataset/type';
import {
  createPaginationSchema,
  OffsetPaginationParamsSchema,
  PaginationResponseSchema
} from '../../../api';
import { IntSchema } from '../../../../common/zod';

/* ============================================================================
 * API: 更新训练数据（或重试所有错误数据）
 * Route: PUT /api/core/dataset/training/updateTrainingData
 * ============================================================================ */
export const UpdateTrainingDataBodySchema = z
  .object({
    datasetId: ObjectIdSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '知识库 ID，不传 dataId 时按知识库范围重试所有最终/阻塞异常'
    }),
    collectionId: ObjectIdSchema.optional().meta({
      example: '68ad85a7463006c963799a06',
      description: '集合 ID，不传 dataId 时按集合范围重试所有最终/阻塞异常'
    }),
    dataId: ObjectIdSchema.optional().meta({
      example: '68ad85a7463006c963799a07',
      description: '训练数据 ID，传入则只重试或更新该训练数据'
    }),
    q: z.string().optional().meta({
      example: '什么是 FastGPT？',
      description:
        '问题/主文本，仅非重建任务允许编辑；内嵌 Base64 图片会转存（q+a 最多 3 张，单图上限 10MB）'
    }),
    a: z.string().optional().meta({
      example: 'FastGPT 是一个 AI Agent 构建平台',
      description:
        '回答/补充文本，仅非重建任务允许编辑，空串表示清空；内嵌 Base64 图片会转存（q+a 最多 3 张，单图上限 10MB）'
    }),
    chunkIndex: z.int().min(0).optional().meta({
      example: 0,
      description: '块索引，仅非重建任务允许编辑'
    })
  })
  .superRefine((data, ctx) => {
    if (!data.collectionId && !data.datasetId && !data.dataId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['collectionId'],
        message: 'collectionId, datasetId or dataId is required'
      });
    }

    if (!data.dataId && data.collectionId && data.datasetId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['collectionId'],
        message: 'collectionId and datasetId cannot be used together without dataId'
      });
    }
  })
  .meta({
    override: {
      anyOf: [
        { required: ['dataId'] },
        { required: ['datasetId'], not: { required: ['collectionId'] } },
        { required: ['collectionId'], not: { required: ['datasetId'] } }
      ]
    }
  });
export type UpdateTrainingDataBody = z.infer<typeof UpdateTrainingDataBodySchema>;

export const UpdateTrainingDataResponseSchema = z.undefined().meta({ description: '更新成功' });
export type UpdateTrainingDataResponse = z.infer<typeof UpdateTrainingDataResponseSchema>;

/* ============================================================================
 * API: 重建数据集向量索引
 * Route: POST /api/core/dataset/training/rebuildEmbedding
 * ============================================================================ */
export const RebuildEmbeddingBodySchema = z.object({
  datasetId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '知识库 ID'
  }),
  vectorModelId: z.string().trim().min(1, '索引模型不可清空').meta({
    description: '新的向量模型 ID，不能与当前模型相同'
  })
});
export type RebuildEmbeddingBody = z.infer<typeof RebuildEmbeddingBodySchema>;

export const RebuildEmbeddingResponseSchema = z.undefined().meta({ description: '重建成功' });
export type RebuildEmbeddingResponse = z.infer<typeof RebuildEmbeddingResponseSchema>;

/* ============================================================================
 * API: 删除训练数据
 * Route: POST /api/core/dataset/training/deleteTrainingData
 * ============================================================================ */
export const DeleteTrainingDataBodySchema = z.object({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  }),
  dataId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a07',
    description: '训练数据 ID'
  })
});
export type DeleteTrainingDataBody = z.infer<typeof DeleteTrainingDataBodySchema>;

export const DeleteTrainingDataResponseSchema = z.undefined().meta({ description: '删除成功' });
export type DeleteTrainingDataResponse = z.infer<typeof DeleteTrainingDataResponseSchema>;

/* ============================================================================
 * API: 获取训练数据详情
 * Route: POST /api/core/dataset/training/getTrainingDataDetail
 * ============================================================================ */
export const GetTrainingDataDetailBodySchema = z.object({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  }),
  dataId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a07',
    description: '训练数据 ID'
  })
});
export type GetTrainingDataDetailBody = z.infer<typeof GetTrainingDataDetailBodySchema>;

export const GetTrainingDataDetailResponseSchema = z
  .object({
    _id: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a07',
      description: '训练数据 ID'
    }),
    datasetId: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a05',
      description: '知识库 ID'
    }),
    collectionId: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a06',
      description: '集合 ID'
    }),
    mode: TrainingModeReadSchema.meta({
      example: TrainingModeEnum.index,
      description: '训练模式'
    }),
    q: z.string().optional().meta({
      example: '什么是 FastGPT？',
      description: '问题/主文本'
    }),
    a: z.string().optional().meta({
      example: 'FastGPT 是一个 AI Agent 构建平台',
      description: '回答/补充文本'
    }),
    imagePreviewUrl: z.string().optional().meta({
      example: 'https://example.com/image.png',
      description: '图片预览 URL（S3 签名链接，有效期30分钟）'
    })
  })
  .nullish()
  .meta({ description: '训练数据详情，数据不存在时为 null' });
export type GetTrainingDataDetailResponse = z.infer<typeof GetTrainingDataDetailResponseSchema>;

/* ============================================================================
 * API: 获取训练错误列表（分页）
 * Route: POST /api/core/dataset/training/getTrainingError
 * ============================================================================ */
export const GetTrainingErrorBodySchema = createPaginationSchema({
  collectionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID'
  })
});
export type GetTrainingErrorBody = z.infer<typeof GetTrainingErrorBodySchema>;

export const TrainingErrorItemSchema = DatasetTrainingSchema.omit({ billId: true }).extend({
  _id: DatasetTrainingSchema.shape._id.meta({
    description: '异常工作项 ID。解析使用集合 ID，QA 原文和分块使用各自的记录 ID'
  }),
  expireAt: DatasetTrainingSchema.shape.expireAt.meta({
    description: '旧队列兼容字段，固定返回 1970-01-01T00:00:00.000Z',
    deprecated: true
  }),
  lockTime: DatasetTrainingSchema.shape.lockTime.meta({
    description:
      '旧队列兼容字段。文档因额度不足暂停时返回 2050-01-01T00:00:00.000Z，其余返回 1970-01-01T00:00:00.000Z',
    deprecated: true
  }),
  weight: DatasetTrainingSchema.shape.weight.meta({
    description: '旧队列兼容字段，固定返回 0',
    deprecated: true
  }),
  retryCount: DatasetTrainingSchema.shape.retryCount.meta({
    description: '旧队列兼容字段，固定返回 0',
    deprecated: true
  }),
  billId: z.string().optional()
});
export type TrainingErrorItemType = z.infer<typeof TrainingErrorItemSchema>;

export const TrainingErrorCollectionSchema = z.object({
  _id: ObjectIdSchema.meta({ description: '集合 ID' }),
  collectionId: ObjectIdSchema.meta({ description: '集合 ID' }),
  name: z.string().meta({ description: '集合名称' }),
  type: DatasetCollectionTypeReadSchema.meta({ description: '集合类型' }),
  sourceName: z.string().optional().meta({ description: '来源名称' }),
  sourceId: z.string().optional().meta({ description: '来源 ID' })
});
export type TrainingErrorCollectionType = z.infer<typeof TrainingErrorCollectionSchema>;

export const TrainingErrorGroupSchema = z.object({
  collection: TrainingErrorCollectionSchema.meta({ description: '集合信息' }),
  items: z.array(TrainingErrorItemSchema).meta({ description: '异常训练记录列表' }),
  errorCount: z.number().meta({
    description: '该集合最终/阻塞异常总数'
  }),
  hasMoreItems: z.boolean().meta({
    description: '该集合是否还有更多异常项未返回'
  })
});
export type TrainingErrorGroupType = z.infer<typeof TrainingErrorGroupSchema>;

export const GetTrainingErrorResponseSchema = PaginationResponseSchema(TrainingErrorItemSchema);
export type GetTrainingErrorResponse = z.infer<typeof GetTrainingErrorResponseSchema>;

export const DatasetTrainingErrorPaginationLimits = {
  defaultItemPageSize: 5,
  maxItemOffset: 100000,
  maxItemPageSize: 20
} as const;

/* ============================================================================
 * API: 获取知识库训练错误列表（分页）
 * Route: POST /api/core/dataset/training/getDatasetTrainingError
 * ============================================================================ */
export const GetDatasetTrainingErrorBodySchema = createPaginationSchema({
  datasetId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '知识库 ID'
  }),
  collectionId: ObjectIdSchema.optional().meta({
    example: '68ad85a7463006c963799a06',
    description: '集合 ID。传入时只分页加载该集合内的异常 chunk'
  }),
  itemPagination: OffsetPaginationParamsSchema.extend({
    offset: IntSchema.max(DatasetTrainingErrorPaginationLimits.maxItemOffset)
      .default(0)
      .meta({ example: 5, description: '集合内异常记录偏移量' }),
    pageSize: IntSchema.positive()
      .max(DatasetTrainingErrorPaginationLimits.maxItemPageSize)
      .default(DatasetTrainingErrorPaginationLimits.defaultItemPageSize)
      .meta({ example: 5, description: '每个集合的异常记录条数' })
  })
    .optional()
    .meta({ description: '指定集合时读取组内分页，集合列表只使用每组的 pageSize' })
});
export type GetDatasetTrainingErrorBody = z.infer<typeof GetDatasetTrainingErrorBodySchema>;

export const GetDatasetTrainingErrorResponseSchema =
  PaginationResponseSchema(TrainingErrorGroupSchema);
export type GetDatasetTrainingErrorResponse = z.infer<typeof GetDatasetTrainingErrorResponseSchema>;

/* ============================================================================
 * API: 检查知识库是否存在训练错误
 * Route: GET /api/core/dataset/training/hasDatasetTrainingError
 * ============================================================================ */
export const HasDatasetTrainingErrorQuerySchema = z.object({
  datasetId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '知识库 ID'
  })
});
export type HasDatasetTrainingErrorQuery = z.infer<typeof HasDatasetTrainingErrorQuerySchema>;

export const HasDatasetTrainingErrorResponseSchema = z.object({
  hasError: z.boolean().meta({
    example: true,
    description: '知识库内是否存在最终/阻塞异常训练记录'
  })
});
export type HasDatasetTrainingErrorResponse = z.infer<typeof HasDatasetTrainingErrorResponseSchema>;

/* ============================================================================
 * API: 获取数据集训练队列状态
 * Route: GET /api/core/dataset/training/getDatasetTrainingQueue
 * ============================================================================ */
export const GetDatasetTrainingQueueQuerySchema = z.object({
  datasetId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '知识库 ID'
  })
});
export type GetDatasetTrainingQueueQuery = z.infer<typeof GetDatasetTrainingQueueQuerySchema>;

export const GetDatasetTrainingQueueResponseSchema = z.object({
  rebuild: z
    .object({
      affectedDataCount: z
        .number()
        .int()
        .nonnegative()
        .meta({ example: 1000, description: '已标记的分块数' }),
      updatedAt: z.coerce
        .date()
        .meta({ example: '2026-12-21T10:00:00.000Z', description: '最近一次提交准备进度的时间' })
    })
    .optional()
    .meta({
      example: { affectedDataCount: 1000, updatedAt: '2026-12-21T10:00:00.000Z' },
      description: '仅索引重建准备期间返回'
    }),
  collectionPermissionTask: DatasetItemSchema.shape.collectionPermissionTask,
  collectionPermissionEnabled: DatasetItemSchema.shape.collectionPermissionEnabled,
  hasTrainingTask: DatasetItemSchema.shape.hasTrainingTask
});
export type GetDatasetTrainingQueueResponse = z.infer<typeof GetDatasetTrainingQueueResponseSchema>;
