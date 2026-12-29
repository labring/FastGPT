import { z } from 'zod';
import { EntityIdStringSchema, normalizeEntityId } from '../../../../common/string/entityId';
import { BoolSchema, IntSchema, queryArrayParam } from '../../../../common/zod';
import {
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum
} from '../../../../common/zod/enum';
import { ModelScopeEnum } from '../../../../core/ai/constants';
import { PlannedDeprecationAtSchema } from '../../../../core/ai/model/schema';
import {
  datasetModelSlotValues,
  DatasetModelSlotWriteSchema,
  modelIssueStatuses,
  ModelIssueStatusReadSchema,
  ModelIssueStatusWriteSchema,
  replaceableModelTypes,
  ReplaceableModelTypeSchema,
  teamModelImpactStatuses
} from '../../../../core/ai/model/issue';
import {
  createPaginationSchema,
  OffsetPaginationParamsSchema,
  OffsetPaginationResponseSchema,
  PaginationResponseSchema
} from '../../../api';
import { ModelProviderSchema } from './api';

/* GET /api/core/ai/model/references/impact/{summary,exists}
 * 当前团队 owner/root 查询发布应用和知识库的模型影响汇总或存在性。Tag: 模型管理。
 */
const ModelIdSchema = z.string().trim().min(1);
const StableModelIdSchema = ModelIdSchema.overwrite(normalizeEntityId);
export const ModelImpactQuerySchema = z.object({
  modelIds: queryArrayParam(z.array(StableModelIdSchema).min(1)).meta({
    example: ['model-a', 'model-b'],
    description: '模型 ID，支持单值、逗号分隔和重复查询参数'
  })
});
export type ModelImpactQuery = z.infer<typeof ModelImpactQuerySchema>;

const ModelImpactItemSchema = z.object({
  modelId: ModelIdSchema.meta({ example: 'model-a', description: '模型 ID 或历史引用标识' }),
  plannedDeprecationAt: PlannedDeprecationAtSchema,
  status: requiredFallbackEnum([...modelIssueStatuses, 'active']).meta({
    example: 'invalid',
    description: '目录中已缺失、已停用、即将下架或可用'
  }),
  source: optionalFallbackEnum(ModelScopeEnum).meta({ example: 'team', description: '模型归属' }),
  type: ReplaceableModelTypeSchema.meta({ example: 'llm', description: '模型类型' }),
  name: z.string().optional().meta({ example: 'GPT-4o', description: '模型名称' }),
  appCount: IntSchema.meta({ example: 3, description: '受影响的已发布应用去重数量' }),
  datasetCount: IntSchema.meta({ example: 2, description: '受影响的知识库去重数量' }),
  requiresVision: z.boolean().optional().meta({
    example: false,
    description: '是否存在知识库图片理解槽位（vlmModelId）引用该模型'
  }),
  requiresAudio: z.boolean().optional().meta({
    example: true,
    description: '是否存在知识库音频理解槽位（audioModelId）引用该模型'
  }),
  requiresVideo: z.boolean().optional().meta({
    example: false,
    description: '是否存在知识库视频理解槽位（videoModelId）引用该模型'
  })
});

const TeamModelImpactItemSchema = ModelImpactItemSchema.required({
  name: true
}).extend({
  source: requiredFallbackEnum(ModelScopeEnum).meta({ example: 'team', description: '模型归属' }),
  type: requiredFallbackEnum(replaceableModelTypes).meta({
    example: 'llm',
    description: '模型类型'
  }),
  status: requiredFallbackEnum(teamModelImpactStatuses).meta({
    example: 'disabled',
    description: '源模型已停用（含软删除）、即将下架或可用'
  })
});
export type ModelImpactItem = z.infer<typeof TeamModelImpactItemSchema>;

export const ModelImpactSummaryResponseSchema = z.object({
  items: z
    .array(TeamModelImpactItemSchema)
    .meta({ description: '至少影响一个已发布应用或知识库的模型汇总' }),
  appCount: IntSchema.meta({ example: 3, description: '合计受影响的已发布应用去重数量' }),
  datasetCount: IntSchema.meta({ example: 2, description: '合计受影响的知识库去重数量' }),
  embeddingDatasetCount: IntSchema.meta({
    example: 2,
    description: '索引模型受影响的知识库数量，仅统计 vectorModelId'
  }),
  vlmDatasetCount: IntSchema.optional().meta({
    example: 1,
    description: '图片理解模型受影响的知识库数量，仅统计 vlmModelId'
  }),
  audioDatasetCount: IntSchema.optional().meta({
    example: 1,
    description: '音频理解模型受影响的知识库数量，仅统计 audioModelId'
  }),
  videoDatasetCount: IntSchema.optional().meta({
    example: 1,
    description: '视频理解模型受影响的知识库数量，仅统计 videoModelId'
  })
});
export type ModelImpactSummaryResponse = z.infer<typeof ModelImpactSummaryResponseSchema>;

/* GET /api/core/ai/model/references/impact/resources
 * 当前团队 owner/root 分页查看引用指定模型的当前发布应用或知识库。Tag: 模型管理。
 */
export const ModelImpactResourcesQuerySchema = createPaginationSchema({
  modelId: StableModelIdSchema.meta({ example: 'model-a', description: '源模型 ID' }),
  resourceType: strictEnum(['app', 'dataset'], {
    reason: '资源类型决定查询哪类资源，非法值必须拒绝以免误查其他类别'
  }).meta({ example: 'app', description: '资源类型' })
});
export type ModelImpactResourcesQuery = z.infer<typeof ModelImpactResourcesQuerySchema>;

const ModelImpactResourceSchema = z.object({
  id: EntityIdStringSchema.meta({ example: '68ad85a7463006c963799a05', description: '资源 ID' }),
  name: z.string().meta({ example: '客服助手', description: '资源名称' }),
  avatar: z.string().optional().meta({ example: '/imgs/avatar.svg', description: '资源头像' }),
  publishedVersionName: z.string().optional().meta({
    example: 'v1.0',
    description: '受影响应用的发布版本名称，知识库不返回此字段'
  })
});
export const ModelImpactResourcesResponseSchema =
  PaginationResponseSchema(ModelImpactResourceSchema);
export type ModelImpactResourcesResponse = z.infer<typeof ModelImpactResourcesResponseSchema>;

export const ModelImpactExistsResponseSchema = z.object({
  exists: z
    .boolean()
    .meta({ example: true, description: '是否存在至少一个受影响的已发布应用或知识库' })
});
export type ModelImpactExistsResponse = z.infer<typeof ModelImpactExistsResponseSchema>;

/* GET /api/core/ai/model/references/sources
 * 当前团队 owner/root 获取候选源模型（含停用、软删除模型）与提供商元数据。Tag: 模型管理。
 */
const ModelReferenceSourceSchema = z.object({
  modelId: StableModelIdSchema.meta({ example: 'model-a', description: '候选源模型 ID' }),
  name: z.string().meta({ example: 'GPT-4o', description: '模型名称' }),
  provider: z.string().meta({ example: 'openai', description: '模型提供商标识' }),
  avatar: z.string().optional().meta({ example: 'model/openai', description: '模型图标' }),
  scope: requiredFallbackEnum(ModelScopeEnum).meta({ example: 'system', description: '模型归属' }),
  type: requiredFallbackEnum(replaceableModelTypes).meta({
    example: 'llm',
    description: '模型类型'
  }),
  isActive: z.boolean().meta({ example: false, description: '模型是否启用，软删除模型为 false' }),
  plannedDeprecationAt: PlannedDeprecationAtSchema,
  isUpcomingDeprecation: z
    .boolean()
    .optional()
    .meta({ example: false, description: '模型是否即将下架' }),
  testMode: z.boolean().optional().meta({ example: false, description: '模型是否处于测试模式' }),
  vision: z.boolean().optional().meta({ example: false, description: 'LLM 是否支持图片理解' }),
  audio: z.boolean().optional().meta({ example: false, description: 'LLM 是否支持音频理解' }),
  video: z.boolean().optional().meta({ example: false, description: 'LLM 是否支持视频理解' })
});
export const ModelReferenceSourcesResponseSchema = z.object({
  models: z
    .array(ModelReferenceSourceSchema)
    .meta({ description: '当前团队可作为替换源的模型，包含停用与软删除模型' }),
  providers: z.array(ModelProviderSchema).meta({ description: '模型提供商元数据' })
});
export type ModelReferenceSourcesResponse = z.infer<typeof ModelReferenceSourcesResponseSchema>;

/* POST /api/core/ai/model/references/replace
 * 当前团队 owner/root 按指定的模型 ID 映射替换。Tag: 模型管理。
 */
/** 禁止同一模型既是源又是目标，避免重放继续改写已完成的引用。 */
const hasOverlappingModelReplacements = (
  replacements: readonly { sourceModelId: string; targetModelId: string }[]
) => {
  const sources = new Set(replacements.map(({ sourceModelId }) => sourceModelId));
  return replacements.some(({ targetModelId }) => sources.has(targetModelId));
};

const SpecificModelReplacementsSchema = z
  .array(
    z
      .object({
        sourceModelId: StableModelIdSchema.meta({
          example: 'model-a',
          description: '待替换模型 ID'
        }),
        targetModelId: StableModelIdSchema.meta({ example: 'model-b', description: '目标模型 ID' })
      })
      .refine(({ sourceModelId, targetModelId }) => sourceModelId !== targetModelId, {
        path: ['targetModelId'],
        message: 'Source and target models must differ'
      })
  )
  .min(1)
  .refine(
    (replacements) =>
      new Set(replacements.map(({ sourceModelId }) => sourceModelId)).size === replacements.length,
    {
      message: 'Source model IDs must be unique'
    }
  )
  .refine((replacements) => !hasOverlappingModelReplacements(replacements), {
    message: 'A model cannot be both a source and a target in the same batch'
  });

export const ReplaceModelReferencesBodySchema = z.object({
  mode: strictEnum(['specific', 'disabled', 'upcoming'], {
    reason: '替换模式决定源模型校验条件，非法值必须拒绝以免写入'
  }).meta({
    example: 'disabled',
    description: 'disabled 接受停用或软删除的源模型，upcoming 要求源即将下架且目标未标记下架'
  }),
  replacements: SpecificModelReplacementsSchema.meta({
    description: '同类型模型之间的替换映射。同一批次源模型与目标模型不能交叉'
  })
});
export type ReplaceModelReferencesBody = z.infer<typeof ReplaceModelReferencesBodySchema>;

export const ReplaceModelReferencesResponseSchema = z.object({
  completed: z.boolean().meta({ example: true, description: '本次请求的替换是否全部完成' }),
  error: z.string().optional().meta({
    example: 'config_model:replace_conditions_changed',
    description: '失败摘要的 i18n 文案键'
  })
});
export type ReplaceModelReferencesResponse = z.infer<typeof ReplaceModelReferencesResponseSchema>;

/* GET /api/core/ai/model/references/issues
 * 按类别查询当前成员可修改的模型问题资源与聚合模型。Tag: 模型管理。
 */
const ModelIssueCategorySchema = strictEnum(['agent', 'tool', 'dataset'], {
  reason: '资源类别决定鉴权和查询范围，非法值必须拒绝以免误查其他类别'
});
export type ModelIssueCategory = z.infer<typeof ModelIssueCategorySchema>;

export const GetModelIssuesQuerySchema = OffsetPaginationParamsSchema.extend({
  category: ModelIssueCategorySchema.meta({
    example: 'agent',
    description: '查询类别：agent（应用与工作流）、tool（工作流插件）、dataset（知识库）'
  }),
  statuses: queryArrayParam(z.array(ModelIssueStatusWriteSchema).min(1))
    .optional()
    .meta({
      example: ['invalid', 'disabled'],
      description: '按问题状态筛选，支持单值、逗号分隔和重复查询参数，未知状态返回参数错误'
    }),
  modelId: StableModelIdSchema.optional().meta({
    example: 'model-a',
    description: '按指定问题模型 ID 筛选资源'
  }),
  withResourceDetails: BoolSchema.optional().meta({
    example: true,
    description: '补充当前页的应用发布版本名或知识库数据量'
  }),
  pageSize: IntSchema.min(1).max(100).default(50).meta({ example: 50, description: '每页资源数' })
});
export type GetModelIssuesQuery = z.infer<typeof GetModelIssuesQuerySchema>;

const ModelIssueItemSchema = z.object({
  modelId: ModelIdSchema.meta({ example: 'model-a', description: '存在问题的模型 ID' }),
  plannedDeprecationAt: PlannedDeprecationAtSchema,
  status: ModelIssueStatusReadSchema.meta({ example: 'invalid', description: '模型问题状态' }),
  slot: optionalFallbackEnum(datasetModelSlotValues).meta({
    example: 'agent',
    description: '知识库模型槽位'
  }),
  name: z.string().optional().meta({ example: 'GPT-4o', description: '模型名称' }),
  type: ReplaceableModelTypeSchema.meta({ example: 'llm', description: '模型类型' }),
  source: optionalFallbackEnum(ModelScopeEnum).meta({ example: 'system', description: '模型归属' })
});

const ModelIssueResourceItemSchema = z.object({
  id: z.string().meta({ example: '68ee0bd23d17260b7829b137', description: '应用或知识库 ID' }),
  name: z.string().meta({ example: '文档助手', description: '资源名称' }),
  avatar: z.string().optional().meta({ example: '/imgs/logo.svg', description: '资源图标' }),
  type: z.string().meta({ example: 'workflow', description: '应用或知识库的资源类型' }),
  parentId: z.string().nullish().meta({ example: null, description: '父文件夹 ID' }),
  updateTime: z.coerce.date().optional().meta({
    example: '2026-12-08T01:00:00.000Z',
    description: '资源更新时间'
  }),
  publishedVersionName: z.string().optional().meta({
    example: '客服上线版',
    description: '应用当前发布版本的显示名称'
  }),
  datasetDataCount: IntSchema.min(0).optional().meta({
    example: 128,
    description: '知识库中的数据条数'
  }),
  issues: z.array(ModelIssueItemSchema).meta({ description: '当前成员可修改的模型问题' })
});
export type ModelIssueResourceItem = z.infer<typeof ModelIssueResourceItemSchema>;

export const GetModelIssuesResponseSchema = OffsetPaginationResponseSchema(
  ModelIssueResourceItemSchema
).extend({
  models: z.array(ModelImpactItemSchema).meta({
    description: '当前类别全部可见问题资源的模型汇总'
  }),
  embeddingDatasetCount: IntSchema.meta({
    example: 1,
    description: '存在索引模型问题且成员有权替换索引模型的可见知识库数量'
  })
});
export type GetModelIssuesResponse = z.infer<typeof GetModelIssuesResponseSchema>;

/* POST /api/core/ai/model/references/replace/personal
 * 当前成员对可修改的应用或知识库逐条提交精确模型替换。Tag: 模型管理。
 */
const PersonalModelReplacementFields = {
  from: StableModelIdSchema.meta({ example: 'model-a', description: '待替换的模型 ID' }),
  to: StableModelIdSchema.meta({ example: 'model-b', description: '有使用权限的已启用目标模型 ID' })
};

const differentPersonalModelIds = ({ from, to }: { from: string; to: string }) => from !== to;
const differentModelIdsError = { path: ['to'], message: 'Source and target models must differ' };
const personalReplacementSourcesAreDisjoint = (pairs: readonly { from: string; to: string }[]) => {
  const sources = new Set(pairs.map(({ from }) => from));
  return !pairs.some(({ to }) => sources.has(to));
};
const disjointModelIdsError = 'A model cannot be both a source and a target in the same resource';

const PersonalAppReplacementItemSchema = z.object({
  appId: EntityIdStringSchema.meta({ description: '待替换模型引用的应用 ID' }),
  replacements: z
    .array(
      z
        .object(PersonalModelReplacementFields)
        .refine(differentPersonalModelIds, differentModelIdsError)
    )
    .min(1)
    .refine((pairs) => new Set(pairs.map(({ from }) => from)).size === pairs.length, {
      message: 'Source model IDs must be unique'
    })
    .refine(personalReplacementSourcesAreDisjoint, { message: disjointModelIdsError })
    .meta({ description: '当前应用的精确模型替换映射' })
});

const PersonalDatasetReplacementItemSchema = z.object({
  datasetId: EntityIdStringSchema.meta({ description: '待替换模型引用的知识库 ID' }),
  replacements: z
    .array(
      z
        .object({
          ...PersonalModelReplacementFields,
          slot: DatasetModelSlotWriteSchema.optional().meta({
            example: 'vlm',
            description: '指定槽位，省略时匹配该知识库中引用源模型且类型兼容的槽位'
          })
        })
        .refine(differentPersonalModelIds, differentModelIdsError)
    )
    .min(1)
    .refine(
      (pairs) =>
        new Set(pairs.map(({ from, slot }) => `${slot ?? '*'}:${from}`)).size === pairs.length,
      {
        message: 'Source model IDs must be unique within each slot'
      }
    )
    .refine(personalReplacementSourcesAreDisjoint, { message: disjointModelIdsError })
    .meta({ description: '当前知识库的精确模型替换映射' })
});

export const ReplacePersonalModelReferencesBodySchema = z.discriminatedUnion('resourceType', [
  z.object({
    resourceType: z.literal('app').meta({ description: '替换已发布应用或工作流插件' }),
    items: z
      .array(PersonalAppReplacementItemSchema)
      .min(1)
      .max(200)
      .refine((items) => new Set(items.map(({ appId }) => appId)).size === items.length, {
        message: 'App IDs must be unique'
      })
      .meta({ description: '待修改的应用及各自的替换项' })
  }),
  z.object({
    resourceType: z.literal('dataset').meta({ description: '替换知识库模型' }),
    items: z
      .array(PersonalDatasetReplacementItemSchema)
      .min(1)
      .max(200)
      .refine((items) => new Set(items.map(({ datasetId }) => datasetId)).size === items.length, {
        message: 'Dataset IDs must be unique'
      })
      .meta({ description: '待修改的知识库及各自的替换项' })
  })
]);
export type ReplacePersonalModelReferencesBody = z.infer<
  typeof ReplacePersonalModelReferencesBodySchema
>;

export const ReplacePersonalModelReferencesResponseSchema = z.object({
  completed: z.boolean().meta({ example: true, description: '本次请求的条目是否全部完成' }),
  error: z.string().optional().meta({
    example: 'config_model:replace_references_failed',
    description: '批量失败摘要的文案键'
  }),
  failedItems: z
    .array(
      z.object({
        id: EntityIdStringSchema.meta({ description: '失败的应用或知识库 ID' }),
        reason: z
          .string()
          .meta({ example: 'config_model:replace_conditions_changed', description: '资源失败原因' })
      })
    )
    .optional()
    .meta({ description: '未能完成的资源列表' })
});
export type ReplacePersonalModelReferencesResponse = z.infer<
  typeof ReplacePersonalModelReferencesResponseSchema
>;
