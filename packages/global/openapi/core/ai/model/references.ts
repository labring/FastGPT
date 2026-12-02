import { z } from 'zod';
import { normalizeEntityId } from '../../../../common/string/entityId';
import { IntSchema, queryArrayParam } from '../../../../common/zod';
import { ModelScopeEnum, ModelTypeEnum } from '../../../../core/ai/constants';
import { ModelProviderSchema, MyModelItemSchema } from './api';

/* GET /api/core/ai/model/references/impact/{summary,summary/invalid,exists,exists/invalid}
 * 当前团队 owner/root 查询发布应用和知识库的模型影响汇总或存在性。Tag: 模型管理。
 */
const ModelIdSchema = z.string().trim().min(1);
const StableModelIdSchema = ModelIdSchema.overwrite(normalizeEntityId);
export const ReplaceableModelTypeSchema = z.enum([
  ModelTypeEnum.llm,
  ModelTypeEnum.embedding,
  ModelTypeEnum.tts,
  ModelTypeEnum.rerank
]);

export const ModelImpactQuerySchema = z.object({
  modelIds: queryArrayParam(z.array(ModelIdSchema).min(1)).meta({
    example: ['model-a', 'model-b'],
    description: '模型 ID，支持单值、逗号分隔和重复查询参数'
  })
});
export type ModelImpactQuery = z.infer<typeof ModelImpactQuerySchema>;

const ModelImpactItemSchema = z.object({
  modelId: ModelIdSchema.meta({ example: 'model-a', description: '模型 ID 或历史引用标识' }),
  status: z.enum(['invalid', 'disabled', 'upcoming_deprecation', 'active']).meta({
    example: 'invalid',
    description: '目录中已缺失、已停用、即将下架或可用'
  }),
  source: z.enum(ModelScopeEnum).optional().meta({ example: 'team', description: '模型归属' }),
  type: ReplaceableModelTypeSchema.optional().meta({ example: 'llm', description: '模型类型' }),
  name: z.string().optional().meta({ example: 'GPT-4o', description: '模型名称' }),
  appCount: IntSchema.meta({ example: 3, description: '受影响的已发布应用去重数量' }),
  datasetCount: IntSchema.meta({ example: 2, description: '受影响的知识库去重数量' })
});
export type ModelImpactItem = z.infer<typeof ModelImpactItemSchema>;

export const ModelImpactSummaryResponseSchema = z.object({
  items: z
    .array(ModelImpactItemSchema)
    .meta({ description: '至少影响一个已发布应用或知识库的模型汇总' }),
  appCount: IntSchema.meta({ example: 3, description: '合计受影响的已发布应用去重数量' }),
  datasetCount: IntSchema.meta({ example: 2, description: '合计受影响的知识库去重数量' }),
  embeddingDatasetCount: IntSchema.meta({
    example: 2,
    description: '索引模型受影响的知识库数量，仅统计 vectorModelId'
  })
});
export type ModelImpactSummaryResponse = z.infer<typeof ModelImpactSummaryResponseSchema>;

export const ModelImpactExistsResponseSchema = z.object({
  exists: z
    .boolean()
    .meta({ example: true, description: '是否存在至少一个受影响的已发布应用或知识库' })
});
export type ModelImpactExistsResponse = z.infer<typeof ModelImpactExistsResponseSchema>;

/* GET /api/core/ai/model/references/sources
 * 当前团队 owner/root 获取可作为替换源的全部模型（含停用模型）与提供商元数据。Tag: 模型管理。
 */
export const ModelReferenceSourcesResponseSchema = z.object({
  models: z
    .array(MyModelItemSchema)
    .meta({ description: '当前团队可作为替换源的全部模型（含停用模型）' }),
  providers: z.array(ModelProviderSchema).meta({ description: '模型提供商元数据' })
});
export type ModelReferenceSourcesResponse = z.infer<typeof ModelReferenceSourcesResponseSchema>;

/* POST /api/core/ai/model/references/replace
 * 当前团队 owner/root 按类型替换失效引用，或按指定的模型映射替换。Tag: 模型管理。
 */
const InvalidModelReplacementsSchema = z
  .object({
    llmModelId: ModelIdSchema.optional().meta({ example: 'llm-id', description: '目标语言模型' }),
    embeddingModelId: ModelIdSchema.optional().meta({
      example: 'embedding-id',
      description: '目标索引模型，存在失效索引引用时必填'
    }),
    ttsModelId: ModelIdSchema.optional().meta({ example: 'tts-id', description: '目标语音模型' }),
    rerankModelId: ModelIdSchema.optional().meta({
      example: 'rerank-id',
      description: '目标重排模型'
    })
  })
  .refine((replacements) => Object.values(replacements).some(Boolean), {
    message: 'At least one replacement model is required'
  });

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

export const ReplaceModelReferencesBodySchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('invalid').meta({ description: '按类别替换失效模型' }),
    replacements: InvalidModelReplacementsSchema.meta({ description: '指定所选类别的目标模型' })
  }),
  z.object({
    mode: z.enum(['specific', 'disabled', 'upcoming']).meta({
      description: '按模型 ID 替换。disabled 要求源已停用，upcoming 要求源即将下架、目标未标记下架'
    }),
    replacements: SpecificModelReplacementsSchema.meta({
      description: '同类型模型之间的替换映射。同一批次源模型与目标模型不能交叉'
    }),
    disableSourceModels: z.boolean().optional().meta({
      example: true,
      description: '替换全部完成后停用本团队的源模型'
    })
  })
]);
export type ReplaceModelReferencesBody = z.infer<typeof ReplaceModelReferencesBodySchema>;

export const ReplaceModelReferencesResponseSchema = z.object({
  completed: z.boolean().meta({ example: true, description: '本次替换是否全部完成' }),
  error: z
    .string()
    .optional()
    .meta({ example: 'Some replacements failed', description: '失败摘要' })
});
export type ReplaceModelReferencesResponse = z.infer<typeof ReplaceModelReferencesResponseSchema>;
