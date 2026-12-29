import {
  LLMModelDocumentSchema,
  ModelTypeOptionalReadSchema
} from '../../../../core/ai/model/schema';
import { z } from 'zod';
import { strictEnum } from '../../../../common/zod/enum';
import { ModelTypeEnum } from '../../../../core/ai/constants';
import { normalizeEntityId } from '../../../../common/string/entityId';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { OutLinkChatAuthSchema } from '../../../../support/permission/chat';

/* ============================================================================
 * API: 批量获取模型展示详情
 * Route: POST /api/core/ai/model/summary
 * Method: POST
 * Description: 返回当前身份对应模型名称、图标和可用状态，不返回执行配置或凭据
 * Tags: ['模型管理', 'Read']
 * ============================================================================ */

export const GetModelSummariesBodySchema = z.object({
  modelIds: z
    .array(z.string().trim().min(1).max(200).overwrite(normalizeEntityId))
    .min(1)
    .max(100)
    .meta({
      description: '待查询的稳定模型 ID，最多 100 个',
      example: ['68ad85a7463006c963799a01']
    }),
  appId: ObjectIdSchema.optional().meta({
    description: '应用 ID；存在时会将应用基线资源中的模型视作有权限',
    example: '68ad85a7463006c963799a05'
  }),
  outLinkAuthData: OutLinkChatAuthSchema.optional().meta({
    description: '外链鉴权数据，使用发布者身份计算权限',
    example: { shareId: 'share-id', outLinkUid: 'out-link-user-id' }
  })
});
export type GetModelSummariesBody = z.infer<typeof GetModelSummariesBodySchema>;

const DisplayModelIdentitySchema = z.object({
  modelId: z.string().meta({ description: '模型稳定 ID', example: '68ad85a7463006c963799a01' }),
  isUpcomingDeprecation: LLMModelDocumentSchema.shape.isUpcomingDeprecation,
  plannedDeprecationAt: LLMModelDocumentSchema.shape.plannedDeprecationAt
});

export const ModelSummarySchema = z.discriminatedUnion('status', [
  DisplayModelIdentitySchema.extend({
    status: z.literal('deleted').meta({ description: '模型不存在' })
  }),
  DisplayModelIdentitySchema.extend({
    type: ModelTypeOptionalReadSchema.meta({
      description: '模型类型，用于应用资源校验；旧版响应可能不包含此字段',
      example: ModelTypeEnum.llm
    }),
    vision: z.boolean().optional().meta({
      example: true,
      description: '语言模型是否开启视觉能力；非语言模型或旧版响应不包含此字段'
    }),
    audio: z.boolean().optional().meta({
      example: true,
      description: '语言模型是否开启音频识别能力；非语言模型或旧版响应不包含此字段'
    }),
    video: z.boolean().optional().meta({
      example: true,
      description: '语言模型是否开启视频识别能力；非语言模型或旧版响应不包含此字段'
    }),
    name: z.string().meta({ description: '模型展示名称；无权限时也用于提示', example: 'GPT-5' }),
    avatar: z
      .string()
      .optional()
      .meta({ description: '模型 logo 地址', example: '/icon/logo.svg' }),
    status: strictEnum(['active', 'disabled', 'forbidden'] as const, {
      reason: 'ModelSummarySchema 判别联合的 status 判别键，不可静默降级'
    }).meta({
      description: '当前身份的可用状态；无权限优先于停用',
      example: 'active'
    })
  })
]);
export type ModelSummary = z.infer<typeof ModelSummarySchema>;

export const GetModelSummariesResponseSchema = z.object({
  models: z.array(ModelSummarySchema).meta({ description: '按请求顺序返回的模型展示详情' })
});
export type GetModelSummariesResponse = z.infer<typeof GetModelSummariesResponseSchema>;
