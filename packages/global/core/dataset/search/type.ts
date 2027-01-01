import { z } from 'zod';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { strictEnum } from '../../../common/zod/enum';
import { DatasetSearchModeEnum } from '../constants';
import {
  DatasetSearchModeReadSchema,
  DatasetSearchModeWriteSchema,
  SearchDataResponseItemSchema
} from '../type';

const TagNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .meta({ description: '标签名称', example: 'department' });
const TagScalarSchema = z
  .union([z.string(), z.number()])
  .meta({ description: '标签比较值', example: 'support' });

/** 公开筛选只接受确定的操作符和值，不承载工作流引用或任意数据库查询。 */
export const DatasetSearchTagConditionSchema = z.discriminatedUnion('op', [
  z.object({
    tag: TagNameSchema,
    op: strictEnum(['$empty', '$notEmpty'] as const, {
      reason: '知识库公开检索标签筛选操作符为判别联合键且直接控制过滤范围，非法操作符须返回 400'
    }).meta({ description: '标签是否为空', example: '$notEmpty' })
  }),
  z.object({
    tag: TagNameSchema,
    op: strictEnum(['$eq', '$ne', '$gt', '$lt', '$gte', '$lte'] as const, {
      reason: '知识库公开检索标签筛选操作符为判别联合键且直接控制过滤范围，非法操作符须返回 400'
    }).meta({ description: '标量比较操作符', example: '$eq' }),
    value: TagScalarSchema
  }),
  z.object({
    tag: TagNameSchema,
    op: strictEnum(['$contains', '$notContains'] as const, {
      reason: '知识库公开检索标签筛选操作符为判别联合键且直接控制过滤范围，非法操作符须返回 400'
    }).meta({ description: '包含比较操作符', example: '$contains' }),
    value: z
      .union([z.string().min(1), z.array(z.string()).min(1)])
      .meta({ description: '匹配的文本或选项', example: 'support' })
  }),
  z.object({
    tag: TagNameSchema,
    op: strictEnum(['$startsWith', '$endsWith', '$regex'] as const, {
      reason: '知识库公开检索标签筛选操作符为判别联合键且直接控制过滤范围，非法操作符须返回 400'
    }).meta({ description: '文本匹配操作符', example: '$startsWith' }),
    value: z.string().min(1).meta({ description: '文本或正则表达式', example: 'support' })
  }),
  z.object({
    tag: TagNameSchema,
    op: strictEnum(['$is', '$isNot', '$in', '$notIn'] as const, {
      reason: '知识库公开检索标签筛选操作符为判别联合键且直接控制过滤范围，非法操作符须返回 400'
    }).meta({ description: '数组比较操作符', example: '$in' }),
    value: z
      .array(z.string())
      .meta({ description: '匹配的选项列表', example: ['support', 'sales'] })
  })
]);
export type DatasetSearchTagCondition = z.infer<typeof DatasetSearchTagConditionSchema>;

export const DatasetSearchFilterSchema = z.strictObject({
  collectionIds: z
    .array(ObjectIdSchema)
    .min(1)
    .max(500)
    .optional()
    .meta({
      description: '限制在这些集合或目录内搜索，与其他筛选条件求交集',
      example: ['507f1f77bcf86cd799439011']
    }),
  createTime: z
    .strictObject({
      gte: z.iso
        .datetime({ offset: true })
        .optional()
        .meta({ description: '创建时间下界，含边界', example: '2026-01-01T00:00:00Z' }),
      lte: z.iso
        .datetime({ offset: true })
        .optional()
        .meta({ description: '创建时间上界，含边界', example: '2026-12-31T23:59:59Z' })
    })
    .refine(
      (range) => range.gte !== undefined || range.lte !== undefined,
      'Time range must not be empty'
    )
    .refine(
      (range) =>
        range.gte === undefined ||
        range.lte === undefined ||
        Date.parse(range.gte) <= Date.parse(range.lte),
      'Start time must not be later than end time'
    )
    .optional()
    .meta({ description: '集合创建时间范围', example: { gte: '2026-01-01T00:00:00Z' } }),
  tags: z
    .strictObject({
      and: z
        .array(DatasetSearchTagConditionSchema)
        .min(1)
        .max(50)
        .optional()
        .meta({
          description: '全部满足的标签条件',
          example: [{ tag: 'department', op: '$eq', value: 'support' }]
        }),
      or: z
        .array(DatasetSearchTagConditionSchema)
        .min(1)
        .max(50)
        .optional()
        .meta({
          description: '至少满足一项的标签条件',
          example: [{ tag: 'department', op: '$eq', value: 'sales' }]
        })
    })
    .refine(
      (tags) => tags.and !== undefined || tags.or !== undefined,
      'Tag conditions must not be empty'
    )
    .optional()
    .meta({
      description: '标签条件；and 与 or 两组之间求交集',
      example: { and: [{ tag: 'department', op: '$eq', value: 'support' }] }
    })
});
export type DatasetSearchFilter = z.infer<typeof DatasetSearchFilterSchema>;

const WeightSchema = z
  .number()
  .min(0)
  .max(1)
  .meta({ description: '权重或阈值，范围 0–1', example: 0.5 });
const ModelIdSchema = z
  .string()
  .trim()
  .min(1)
  .meta({ description: '模型 ID；省略时使用有权调用的默认模型', example: 'model-identifier' });
export const DatasetSearchQueryTextSchema = z
  .string()
  .trim()
  .max(10000)
  .refine((text) => !text.includes('\0'), {
    message: 'Query text cannot contain null characters'
  })
  .meta({
    description: '查询文本，trim 后最多 10000 字符；与图片至少提供一项',
    example: '如何创建知识库？'
  });
const QueryImageKeysSchema = z
  .array(z.string().min(1))
  .max(10)
  .meta({
    description: '本团队上传的临时图片对象 key，最多 10 张',
    example: ['temp/teamId/search-image.png']
  });

const MaxTokensSchema = z.number().int().min(1).meta({
  description: '结果总 token 预算，无业务上限；保留完整数据块，最后一块可能使预算超出',
  example: 25000
});
const ResultSimilaritySchema = WeightSchema.default(0).meta({
  description:
    '沿用检索分数阈值语义；仅在显式开启重排或单索引模型语义检索时生效，跨模型自动重排时跳过阈值过滤，是否生效以 usingSimilarityFilter 为准',
  example: 0
});

/** 结构化 JSON 协议严格校验数值和布尔类型，拒绝字符串等隐式转换；顶层、retrieval 与标签条件按默认剥离未知字段以兼容滚动升级。 */
export const DatasetSearchParamsSchema = z.object({
  scope: z
    .strictObject({
      datasetIds: z
        .array(ObjectIdSchema)
        .min(1)
        .max(100)
        .meta({
          description:
            '目标知识库 ID，最多 100 个；服务端去重，逐个校验读取权限；支持不同索引模型的知识库联合检索，单次检索最多支持 10 种不同的索引模型',
          example: ['507f1f77bcf86cd799439011']
        }),
      filter: DatasetSearchFilterSchema.optional().meta({
        description: '集合与标签筛选，需要服务端提供筛选能力',
        example: { collectionIds: ['507f1f77bcf86cd799439012'] }
      })
    })
    .meta({ description: '搜索范围', example: { datasetIds: ['507f1f77bcf86cd799439011'] } }),
  query: z
    // 两种输入分支同时表达运行时约束与文档必填关系，纯文本和纯图片均保留默认补齐。
    .union([
      z.strictObject({
        text: DatasetSearchQueryTextSchema.min(1).meta(DatasetSearchQueryTextSchema.meta() ?? {}),
        imageKeys: QueryImageKeysSchema.default([])
      }),
      z.strictObject({
        imageKeys: QueryImageKeysSchema.min(1).meta(QueryImageKeysSchema.meta() ?? {}),
        text: DatasetSearchQueryTextSchema.default('')
      })
    ])
    .meta({ description: '搜索内容', example: { text: '如何创建知识库？' } }),
  retrieval: z
    .object({
      mode: DatasetSearchModeWriteSchema.default(DatasetSearchModeEnum.embedding).meta({
        description: 'embedding、fullTextRecall 或 mixedRecall',
        example: 'mixedRecall'
      }),
      embeddingWeight: WeightSchema.default(0.5).meta({
        description: '混合检索中向量结果的融合权重',
        example: 0.5
      })
    })
    .prefault({})
    .meta({ description: '召回配置', example: { mode: 'mixedRecall', embeddingWeight: 0.5 } }),
  rerank: z
    .discriminatedUnion('enabled', [
      z.object({
        enabled: z.literal(false).meta({
          description:
            '显式关闭重排（仅单索引模型或纯全文检索支持；跨不同索引模型非全文检索将报错）',
          example: false
        }),
        modelId: z.never().optional(),
        candidateNum: z.never().optional(),
        weight: z.never().optional()
      }),
      z.object({
        enabled: z.literal(true).meta({ description: '启用重排', example: true }),
        modelId: ModelIdSchema.optional(),
        candidateNum: z.number().int().min(10).max(100).optional().meta({
          description: '重排候选数，范围 10–100；省略时使用默认值 100',
          example: 100
        }),
        weight: WeightSchema.default(0.5).meta({ description: '重排结果的融合权重', example: 0.5 })
      })
    ])
    .optional()
    .meta({
      description:
        '重排配置。省略时单模型默认不重排，跨多索引模型联合检索（非全文检索且含文本查询）将自动使用系统默认重排模型融合（未配置默认重排模型或无使用权限时直接报错）；显式传入 enabled=false 仅支持单索引模型或纯全文检索，跨不同索引模型非全文检索将拒绝执行；关闭时不能传模型或权重',
      example: { enabled: false }
    }),
  queryExtension: z
    .discriminatedUnion('enabled', [
      z.strictObject({
        enabled: z.literal(false).meta({ description: '关闭查询扩展', example: false })
      }),
      z.strictObject({
        enabled: z.literal(true).meta({ description: '启用查询扩展', example: true }),
        modelId: ModelIdSchema.optional(),
        background: z
          .string()
          .max(100000)
          .default('')
          .meta({ description: '帮助模型理解查询的背景信息', example: 'FastGPT 使用文档' })
      })
    ])
    .default({ enabled: false })
    .meta({ description: '查询扩展配置', example: { enabled: false } }),
  result: z
    .union([
      // 禁止另一种预算，使 TypeScript 类型也互斥；HTTP 双传兼容由入口单独归一化。
      z.strictObject({
        maxTokens: MaxTokensSchema,
        topk: z.never().optional(),
        similarity: ResultSimilaritySchema
      }),
      z.strictObject({
        topk: z.number().int().min(1).max(100).default(20).meta({
          description: '返回排序后的前 k 条，范围 1–100；未传两种预算时默认 20，不做 token 过滤',
          example: 20
        }),
        maxTokens: z.never().optional(),
        similarity: ResultSimilaritySchema
      })
    ])
    .prefault({})
    .meta({
      description: '条数和 token 预算二选一；未指定时默认 topk=20，不设置 token 预算',
      example: { topk: 20, similarity: 0 }
    })
});
export type DatasetSearchInput = z.input<typeof DatasetSearchParamsSchema>;
export type DatasetSearchParams = z.output<typeof DatasetSearchParamsSchema>;

export const DatasetSearchResultSchema = z.object({
  list: z
    .array(SearchDataResponseItemSchema)
    .meta({ description: '合并排序后的知识库数据块', example: [] }),
  meta: z
    .object({
      durationMs: z.number().nonnegative().meta({ description: '搜索耗时，毫秒', example: 128 }),
      searchMode: DatasetSearchModeReadSchema.meta({
        description: '本次检索模式',
        example: 'mixedRecall'
      }),
      maxTokens: z.number().optional().meta({
        description: '本次结果 token 预算；topk 模式下无 token 预算时省略',
        example: 5000
      }),
      similarity: z.number().meta({ description: '本次相似度阈值', example: 0 }),
      usingSimilarityFilter: z
        .boolean()
        .meta({ description: '本次是否实际启用相似度过滤', example: true }),
      usingReRank: z.boolean().meta({ description: '本次是否实际执行重排', example: false }),
      queryExtensionModelId: z
        .string()
        .optional()
        .meta({ description: '实际执行查询扩展的模型 ID', example: 'model-identifier' })
    })
    .meta({
      description: '搜索执行信息',
      example: {
        durationMs: 128,
        searchMode: 'mixedRecall',
        maxTokens: 5000,
        similarity: 0,
        usingSimilarityFilter: true,
        usingReRank: false
      }
    })
});
export type DatasetSearchResult = z.infer<typeof DatasetSearchResultSchema>;
