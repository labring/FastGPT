/* v8 ignore file */
import { ModelScopeEnum, ModelTypeEnum, REASONING_EFFORT_LEVELS } from '../constants';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import { getDeprecationDayStart } from './deprecation';
import z from 'zod';

export const ReasoningEffortLevelSchema = strictEnum(REASONING_EFFORT_LEVELS, {
  reason:
    '思考等级用于模型创建/更新/JSON 导入写校验与回填校验，读边界已在 transform.ts 预先过滤未知等级'
}).meta({
  description: '模型支持的思考等级，取值对齐 AI Proxy 思考等级配置',
  example: 'medium'
});
export type ReasoningEffortLevel = z.infer<typeof ReasoningEffortLevelSchema>;

/** 思考等级读契约：保留合法等级、`null`（跟随模型默认）与 `undefined`（未配置），历史或跨版本未知值降级为 `undefined`。 */
export const ReasoningEffortLevelReadSchema = z
  .union([z.null(), optionalFallbackEnum(REASONING_EFFORT_LEVELS)])
  .meta({
    description:
      '模型思考等级读契约：保留合法等级、null（跟随模型默认）与 undefined，未知值降级为 undefined'
  });

/** LLM 阶梯上限由 maxInputTokensK 固定为 K Tokens，避免同一字段在不同版本中按不同单位解释。 */
export const ModelPriceTierSchema = z.object({
  maxInputTokensK: z
    .number()
    .int()
    .positive()
    .optional()
    .meta({ description: '本档输入上限，单位 K Tokens；省略表示无限', example: 32 }),
  inputPrice: z.number().min(0).meta({ description: '每百万输入 Tokens 的积分单价', example: 2 }),
  outputPrice: z.number().min(0).meta({ description: '每百万输出 Tokens 的积分单价', example: 4 }),
  // 必须区分未配置与显式 0，不能把 null 或空字符串转换为免费。
  cacheReadPrice: z.number().min(0).optional().meta({
    description: '每百万缓存读取 Tokens 的积分单价；缺省沿用输入价，0 表示免费',
    example: 0.2
  }),
  cacheCreationPrice: z.number().min(0).optional().meta({
    description: '每百万缓存创建 Tokens 的积分单价；缺省沿用输入价，0 表示免费',
    example: 2.5
  })
});
export type ModelPriceTierType = z.infer<typeof ModelPriceTierSchema>;

/** STT 与 TTS 支持独立计价口径；其他类型仍由模型类型确定分母。 */
export const ModelPricingSchema = z.object({
  type: strictEnum(['duration', 'characters', 'tokens'], {
    reason: '计价口径决定扣费分母并直接用于 DAL 写入契约，拒绝非法计价类型落库'
  })
    .optional()
    .meta({
      description: 'STT/TTS 计价类型'
    }),
  inputPrice: ModelPriceTierSchema.shape.inputPrice.optional(),
  outputPrice: ModelPriceTierSchema.shape.outputPrice.optional(),
  tiers: z
    .array(ModelPriceTierSchema)
    .max(5)
    .optional()
    .meta({ description: 'LLM 阶梯价格，下限从上一档上限推导' }),
  unitPrice: z.number().min(0).optional().meta({
    description: '综合单价；Token/TTS 字符每百万数量，STT 时长模式固定为每 60 秒',
    example: 2
  })
});
export type ModelPricingType = z.infer<typeof ModelPricingSchema>;
export const LLMModelPricingSchema = ModelPricingSchema.omit({
  unitPrice: true,
  inputPrice: true,
  outputPrice: true,
  type: true
});
export const UnitModelPricingSchema = ModelPricingSchema.omit({
  tiers: true,
  inputPrice: true,
  outputPrice: true,
  type: true
});
const TTSCharacterPricingSchema = z.object({
  type: z.literal('characters'),
  unitPrice: UnitModelPricingSchema.shape.unitPrice.meta({
    description: '每百万字符的积分单价',
    example: 2
  })
});
const TTSTokenPricingSchema = z.object({
  type: z.literal('tokens'),
  inputPrice: ModelPricingSchema.shape.inputPrice,
  outputPrice: ModelPricingSchema.shape.outputPrice
});
/** TTS 价格支持按字符（每百万字符单价）或按 Tokens（每百万输入/输出分别定价）。 */
export const TTSModelPricingSchema = z.discriminatedUnion('type', [
  TTSCharacterPricingSchema,
  TTSTokenPricingSchema
]);
export type TTSModelPricingType = z.infer<typeof TTSModelPricingSchema>;
/** STT 价格必须明确声明口径；旧数据由后台迁移补齐。 */
export const STTModelPricingSchema = z.union([
  z.object({
    type: z.literal('duration'),
    unitPrice: UnitModelPricingSchema.shape.unitPrice.meta({
      description: '每 60 秒的积分单价',
      example: 0.2
    })
  }),
  z.object({
    type: z.literal('tokens'),
    inputPrice: ModelPricingSchema.shape.inputPrice,
    outputPrice: ModelPricingSchema.shape.outputPrice
  })
]);
export type STTModelPricingType = z.infer<typeof STTModelPricingSchema>;
export const PriceTypeSchema = z.object({ pricing: ModelPricingSchema.optional() });
export type PriceType = z.infer<typeof PriceTypeSchema>;

/**
 * 模型类型专属配置。公共业务字段保留在 ai_models 顶层，只有不同类型之间存在差异的
 * 请求能力与默认参数进入 config，避免运行时将插件返回对象整体覆盖数据库配置。
 */
export const LLMModelConfigSchema = z.object({
  maxContext: z.number(),
  maxResponse: z.number(),
  quoteMaxToken: z.number(),
  // null 明确表示模型不支持或未配置温度，允许 API 与数据库保留这一语义。
  maxTemperature: z.number().nullish(),
  showTopP: z.boolean().optional(),
  responseFormatList: z.array(z.string()).optional(),
  showStopSign: z.boolean().optional(),
  censor: z.boolean().optional().meta({
    deprecated: true,
    description: '已弃用：敏感词校验已迁移至内容审查策略，运行时不再读取该字段'
  }),
  vision: z.boolean().optional(),
  audio: z.boolean().optional(),
  video: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  reasoningEffort: z.boolean().optional(),
  reasoningEffortList: z
    .array(ReasoningEffortLevelSchema)
    .optional()
    .meta({
      description: '模型可用的思考等级列表，取值对齐 AI Proxy 思考等级配置',
      example: ['none', 'low', 'medium', 'high']
    }),
  functionCall: z.boolean().optional(),
  toolChoice: z.boolean().optional(),
  defaultSystemChatPrompt: z.string().optional(),
  defaultConfig: z.record(z.string(), z.any()).optional(),
  fieldMap: z.record(z.string(), z.string()).optional()
});
export type LLMModelConfigType = z.infer<typeof LLMModelConfigSchema>;

export const EmbeddingModelConfigSchema = z.object({
  defaultToken: z.number(),
  maxToken: z.number(),
  weight: z.number().default(0),
  hidden: z.boolean().optional(),
  vision: z.boolean().optional(),
  normalization: z.boolean().optional(),
  batchSize: z.number().optional(),
  defaultConfig: z.record(z.string(), z.any()).optional(),
  dbConfig: z.record(z.string(), z.any()).optional(),
  queryConfig: z.record(z.string(), z.any()).optional()
});
export type EmbeddingModelConfigType = z.infer<typeof EmbeddingModelConfigSchema>;

export const RerankModelConfigSchema = z.object({
  maxToken: z.number().optional(),
  defaultConfig: z.record(z.string(), z.any()).optional()
});
export type RerankModelConfigType = z.infer<typeof RerankModelConfigSchema>;

export const TTSModelConfigSchema = z.object({
  voices: z.array(z.object({ label: z.string(), value: z.string() }))
});
export type TTSModelConfigType = z.infer<typeof TTSModelConfigSchema>;

export const STTModelConfigSchema = z.object({});
export type STTModelConfigType = z.infer<typeof STTModelConfigSchema>;

/** 模型作用域写契约：缺省时由文档 Schema 默认为 `system`，显式传入非法值必须拒绝。 */
export const ModelScopeWriteSchema = strictEnum(ModelScopeEnum, {
  reason: '模型作用域决定 system/team 权限分桶与创建/更新写校验，拒绝非法值静默降级为 system'
});

/** 模型作用域读契约：历史或跨版本未知作用域回退为 `'unknown'`，消费入口须显式 fail-closed 处理。 */
export const ModelScopeReadSchema = fallbackEnum(ModelScopeEnum);
export type ModelScopeRead = z.infer<typeof ModelScopeReadSchema>;

/** 模型类型写契约：写入持久化与模板引用仅接受已知模型类型，拒绝非法值静默降级。 */
export const ModelTypeWriteSchema = strictEnum(ModelTypeEnum, {
  reason: '模型类型写入与模板引用契约仅接受已知模型类型，拒绝非法类型落库或匹配模板'
});

/** 模型类型可选读契约：缺省或跨版本未知模型类型统一回退为 `undefined`，避免摘要/展示读取报错。 */
export const ModelTypeOptionalReadSchema = optionalFallbackEnum(ModelTypeEnum);

/** 支持管理员选择的日期及导出 JSON 中的绝对时间，拒绝无时区的本地时间。 */
export const PlannedDeprecationAtSchema = z
  .union([z.iso.date(), z.iso.datetime({ offset: true }), z.date()])
  .transform(getDeprecationDayStart)
  .pipe(z.date())
  .nullish()
  .meta({
    description: '系统模型计划下架时间，按东八区所选日期零点保存。更新省略时保留，null 清空',
    example: '2027-03-31T00:00:00+08:00'
  });

const AIModelDocumentBaseSchema = PriceTypeSchema.extend({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  name: z.string().trim().min(1),
  scope: ModelScopeWriteSchema.default(ModelScopeEnum.system),
  sortOrder: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().meta({
    description: '同一作用域内的模型展示 rank，数值越小越靠前'
  }),
  tmbId: ObjectIdSchema.nullish(),
  teamId: ObjectIdSchema.nullish(),
  isActive: z.boolean().optional(),
  plannedDeprecationAt: PlannedDeprecationAtSchema,
  isUpcomingDeprecation: z.boolean().optional().meta({
    description: '模型是否即将下架',
    example: true
  }),
  requestUrl: z.string().optional(),
  requestAuth: z.string().optional(),
  testMode: z.boolean().optional()
});

export const LLMModelDocumentSchema = AIModelDocumentBaseSchema.extend({
  pricing: LLMModelPricingSchema.optional().meta({
    description: 'LLM 每百万 Tokens 阶梯价格；缺省免费',
    example: { tiers: [{ inputPrice: 2, outputPrice: 4 }] }
  }),
  type: z.literal(ModelTypeEnum.llm),
  config: LLMModelConfigSchema
});

export const EmbeddingModelDocumentSchema = AIModelDocumentBaseSchema.extend({
  pricing: UnitModelPricingSchema.optional().meta({
    description: '每固定计价单位的积分单价；缺省免费',
    example: { unitPrice: 2 }
  }),
  type: z.literal(ModelTypeEnum.embedding),
  config: EmbeddingModelConfigSchema
});

export const RerankModelDocumentSchema = AIModelDocumentBaseSchema.extend({
  pricing: UnitModelPricingSchema.optional().meta({
    description: '每固定计价单位的积分单价；缺省免费',
    example: { unitPrice: 2 }
  }),
  type: z.literal(ModelTypeEnum.rerank),
  config: RerankModelConfigSchema
});

export const TTSModelDocumentSchema = AIModelDocumentBaseSchema.extend({
  pricing: TTSModelPricingSchema.optional().meta({
    description: 'TTS 固定按每百万字符或每百万 Tokens 计价；缺省免费',
    example: { type: 'characters', unitPrice: 2 }
  }),
  type: z.literal(ModelTypeEnum.tts),
  config: TTSModelConfigSchema
});

export const STTModelDocumentSchema = AIModelDocumentBaseSchema.extend({
  pricing: STTModelPricingSchema.optional().meta({
    description: 'STT 固定按每 60 秒或每百万 Tokens 计价；缺省免费',
    example: { type: 'duration', unitPrice: 2 }
  }),
  type: z.literal(ModelTypeEnum.stt),
  config: STTModelConfigSchema
});

/** ai_models 持久化后的标准形态；modelId 由 MongoDB `_id` 提供，不重复存储。 */
export const AIModelDocumentDataSchema = z.discriminatedUnion('type', [
  LLMModelDocumentSchema,
  EmbeddingModelDocumentSchema,
  TTSModelDocumentSchema,
  STTModelDocumentSchema,
  RerankModelDocumentSchema
]);
export type AIModelDocumentDataType = z.infer<typeof AIModelDocumentDataSchema>;

/** 运行时模型数据。modelId 来自 MongoDB `_id`，avatar 由 provider 派生。 */
const RuntimeModelFields = {
  modelId: z.string(),
  avatar: z.string().optional()
};

export const LLMModelDataSchema = LLMModelDocumentSchema.extend(RuntimeModelFields);
export const EmbeddingModelDataSchema = EmbeddingModelDocumentSchema.extend(RuntimeModelFields);
export const TTSModelDataSchema = TTSModelDocumentSchema.extend(RuntimeModelFields);
export const STTModelDataSchema = STTModelDocumentSchema.extend(RuntimeModelFields);
export const RerankModelDataSchema = RerankModelDocumentSchema.extend(RuntimeModelFields);

export const AIModelDataSchema = z.discriminatedUnion('type', [
  LLMModelDataSchema,
  EmbeddingModelDataSchema,
  TTSModelDataSchema,
  STTModelDataSchema,
  RerankModelDataSchema
]);
export type AIModelDataType = z.infer<typeof AIModelDataSchema>;

/**
 * 模型引用只允许稳定 ID 与废弃的系统 model 标识。非空 modelId 必须优先解析，
 * 不得因 ID 无效而降级使用 model。
 */
export type ModelReferenceType = {
  modelId?: string | null;
  /** @deprecated 新数据只写 modelId。 */
  model?: string | null;
};

export type LLMModelDataType = Extract<AIModelDataType, { type: ModelTypeEnum.llm }>;
export type EmbeddingModelDataType = Extract<AIModelDataType, { type: ModelTypeEnum.embedding }>;
export type RerankModelDataType = Extract<AIModelDataType, { type: ModelTypeEnum.rerank }>;
export type TTSModelDataType = Extract<AIModelDataType, { type: ModelTypeEnum.tts }>;
export type STTModelDataType = Extract<AIModelDataType, { type: ModelTypeEnum.stt }>;
