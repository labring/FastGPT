import z from 'zod';
import type { ZodOpenApiMetadata } from 'zod-openapi';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { strictEnum } from '../../../../common/zod/enum';
import { OpenObjectOpenApiMeta } from '../../../../common/zod/openapi';
import { ChatIdSchema } from '../../../../core/chat/schema';
import { WorkflowInterruptAnswerItemSchema } from '../../../../core/workflow/checkpoint/type';
import { ChatAuthProxySchema, OutLinkChatAuthSchema } from '../../../../support/permission/chat';
import { createOutLinkChatTargetInputSchema, transformChatAuthTargetInput } from '../api';
import { withChatApiIdentity } from '../identity';

/* ============================================================================
 * API: 提交工作流交互中断答卷
 * Route: POST /api/core/chat/interrupt/submit
 * Method: POST
 * Description: 按 interruptId 提交单张或多张并行交互卡片答卷；活跃运行态走原地热唤醒，静止态走冷恢复并入队执行
 * Tags: ['Chat', 'Workflow', 'Write']
 * ============================================================================ */
const SubmitChatInterruptStreamModeSchema = strictEnum(['attach', 'existing'], {
  reason: '交互提交返回的流消费模式严格限于 attach（挂接新流）与 existing（复用当前活跃流）'
});

const SubmitChatInterruptCustomUidSchema = z.string().min(1).max(1024).optional().meta({
  example: 'customer-42',
  description:
    '仅普通应用的 API Key 调用支持。精确匹配对话的外部使用者 ID（outLinkUid），不匹配 tmbId；省略时保留原访问范围，传入时限制读取与提交。最长 1024 字符，不接受空字符串或 null，不改变鉴权成员。'
});

const SubmitChatInterruptBodyCommonShape = {
  chatId: ChatIdSchema.min(1).meta({
    example: '1234567890',
    description: '会话 ID'
  }),
  answers: z
    .array(WorkflowInterruptAnswerItemSchema)
    .min(1)
    .max(50)
    .meta({
      example: [{ interruptId: 'int_abc123', payload: { approve: true } }],
      description: '待提交的交互答卷列表（支持单卡独立提交或多卡批量提交）'
    }),
  variables: z
    .record(z.string(), z.unknown())
    .optional()
    .meta({
      ...OpenObjectOpenApiMeta,
      example: {},
      description: '可选附加运行时全局变量'
    }),
  detail: z.boolean().optional().meta({
    example: true,
    description: '是否在恢复流中推送节点运行详情事件'
  }),
  retainDatasetCite: z.boolean().optional().meta({
    example: false,
    description: '是否保留知识库引用标记'
  }),
  metadata: z
    .record(z.string(), z.unknown())
    .optional()
    .meta({
      ...OpenObjectOpenApiMeta,
      example: {},
      description: '可选会话附加元数据'
    })
};

/**
 * 交互中断提交仅支持应用会话、APP API Key 与外链会话三类入口（不支持 Skill 调试或辅助生成会话）。
 * 外链优先并忽略低优先级 appId；显式传入无效外链数据时不得回退到普通应用鉴权。
 */
export const SubmitChatInterruptBodyRawSchema = z
  .union([
    withChatApiIdentity(
      z
        .object({
          appId: ObjectIdSchema.meta({
            example: '68ad85a7463006c963799a05',
            description: '应用 ID，使用 API Key 或登录态鉴权。'
          }),
          skillId: z.never().optional(),
          sourceType: z.never().optional(),
          outLinkAuthData: z.never().optional(),
          customUid: SubmitChatInterruptCustomUidSchema,
          authProxy: ChatAuthProxySchema.optional(),
          ...SubmitChatInterruptBodyCommonShape
        })
        .meta({
          title: '应用会话',
          description: '通过 appId 定位应用，使用 API Key 或登录态鉴权。'
        } satisfies ZodOpenApiMetadata),
      {
        completion: true,
        showProxy: true,
        hideFields: ['skillId', 'sourceType', 'outLinkAuthData']
      }
    ),
    withChatApiIdentity(
      z
        .object({
          appId: z.never().optional(),
          skillId: z.never().optional(),
          sourceType: z.never().optional(),
          outLinkAuthData: z.never().optional(),
          customUid: SubmitChatInterruptCustomUidSchema,
          authProxy: ChatAuthProxySchema.optional(),
          ...SubmitChatInterruptBodyCommonShape
        })
        .meta({
          title: '应用 API Key（无需 appId）',
          description:
            'Authorization 使用绑定应用的 APP API Key 时无需传 appId，服务端从 Key 绑定取得应用。个人密钥和登录态不能使用此省略方式。'
        } satisfies ZodOpenApiMetadata),
      {
        completion: true,
        showProxy: false,
        hideFields: ['appId', 'skillId', 'sourceType', 'outLinkAuthData']
      }
    ),
    z
      .object({
        outLinkAuthData: OutLinkChatAuthSchema.meta({
          description:
            '外链鉴权对象，包含 shareId 和 outLinkUid。优先于 appId，忽略低优先级字段；允许同时携带 token/Cookie，受保护外链仍需校验登录态。'
        }),
        appId: z.never().optional().catch(undefined),
        skillId: z.never().optional(),
        sourceType: z.never().optional(),
        customUid: z.never().optional(),
        authProxy: z.never().optional(),
        ...SubmitChatInterruptBodyCommonShape
      })
      .meta({
        title: '外链会话',
        description:
          '通过 outLinkAuthData 解析真实应用，优先于 appId 和请求头身份，受保护外链仍需 token/Cookie 校验登录态。',
        override: ({ jsonSchema }) => {
          delete jsonSchema.properties?.skillId;
          delete jsonSchema.properties?.sourceType;
          delete jsonSchema.properties?.customUid;
          delete jsonSchema.properties?.authProxy;
        }
      } satisfies ZodOpenApiMetadata)
  ])
  .meta({
    example: {
      appId: '68ad85a7463006c963799a05',
      chatId: '1234567890',
      answers: [{ interruptId: 'int_abc123', payload: 'Option A' }]
    }
  });
export const SubmitChatInterruptBodySchema = SubmitChatInterruptBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type SubmitChatInterruptBodyInput = z.input<typeof SubmitChatInterruptBodyRawSchema>;

export const SubmitChatInterruptResponseSchema = z
  .object({
    runId: z.string().min(1).meta({
      example: '0c7a2d5a-8e34-4a4c-a9f8-1234567890ab',
      description: '本次热唤醒命中的活跃运行 ID 或冷恢复新签发的运行 ID'
    }),
    epoch: z.number().int().positive().meta({
      example: 1,
      description: '运行代次号'
    }),
    streamMode: SubmitChatInterruptStreamModeSchema.meta({
      example: 'attach',
      description:
        '流接入模式：existing 表示复用当前已打开的 SSE，attach 表示通过 /api/core/chat/resume 挂接新流'
    }),
    acceptedInterruptIds: z.array(z.string().min(1)).meta({
      example: ['int_abc123'],
      description: '本次已成功受理的交互中断 ID 列表'
    })
  })
  .meta({
    example: {
      runId: '0c7a2d5a-8e34-4a4c-a9f8-1234567890ab',
      epoch: 1,
      streamMode: 'attach',
      acceptedInterruptIds: ['int_abc123']
    }
  });
export type SubmitChatInterruptResponse = z.infer<typeof SubmitChatInterruptResponseSchema>;

/* ============================================================================
 * API: 取消（放弃）当前会话未决工作流交互
 * Route: POST /api/core/chat/interrupt/cancel
 * Method: POST
 * Description: 放弃当前会话所有未决交互，将对应 pending 卡片置为 expired、物理清理 chat_checkpoints 并在运行中触发停止
 * Tags: ['Chat', 'Workflow', 'Write']
 * ============================================================================ */
export const CancelChatInterruptBodyRawSchema = createOutLinkChatTargetInputSchema({
  chatId: ChatIdSchema.min(1).meta({
    example: '1234567890',
    description: '会话 ID'
  }),
  outLinkAuthData: OutLinkChatAuthSchema.optional().meta({
    description: '外链鉴权数据'
  })
}).meta({
  example: {
    appId: '68ad85a7463006c963799a05',
    chatId: '1234567890'
  }
});
export const CancelChatInterruptBodySchema = CancelChatInterruptBodyRawSchema.transform(
  transformChatAuthTargetInput
);
export type CancelChatInterruptBodyInput = z.input<typeof CancelChatInterruptBodyRawSchema>;

export const CancelChatInterruptResponseSchema = z
  .object({
    cancelled: z.boolean().meta({
      example: true,
      description: '是否清理了活跃交互断点或触发了运行中停止'
    }),
    expiredInterruptIds: z.array(z.string().min(1)).meta({
      example: ['int_abc123'],
      description: '已标记为过期的交互中断 ID 列表'
    })
  })
  .meta({
    example: {
      cancelled: true,
      expiredInterruptIds: ['int_abc123']
    }
  });
export type CancelChatInterruptResponse = z.infer<typeof CancelChatInterruptResponseSchema>;
