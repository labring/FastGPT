import z from 'zod';
import { strictEnum } from '../../../../common/zod/enum';
import { OpenObjectOpenApiMeta } from '../../../../common/zod/openapi';
import { ChatIdSchema } from '../../../../core/chat/schema';
import { WorkflowInterruptAnswerItemSchema } from '../../../../core/workflow/checkpoint/type';
import { OutLinkChatAuthSchema } from '../../../../support/permission/chat';
import { createOutLinkChatTargetInputSchema, transformChatAuthTargetInput } from '../api';

/* ============================================================================
 * API: 提交工作流交互中断答卷
 * Route: POST /api/core/chat/interrupt/submit
 * Method: POST
 * Description: 按 interruptId 提交单张或多张并行交互卡片答卷；活跃运行态走原地热唤醒，静止态走冷恢复并入队执行
 * Tags: ['Chat', 'Workflow', 'Write']
 * ============================================================================ */
export const SubmitChatInterruptStreamModeSchema = strictEnum(['attach', 'existing'], {
  reason: '交互提交返回的流消费模式严格限于 attach（挂接新流）与 existing（复用当前活跃流）'
});
export type SubmitChatInterruptStreamMode = z.infer<typeof SubmitChatInterruptStreamModeSchema>;

export const SubmitChatInterruptBodyRawSchema = createOutLinkChatTargetInputSchema({
  chatId: ChatIdSchema.min(1).meta({
    example: '1234567890',
    description: '会话 ID'
  }),
  outLinkAuthData: OutLinkChatAuthSchema.optional().meta({
    description: '外链鉴权数据'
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
}).meta({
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
export type SubmitChatInterruptBodyRuntime = z.infer<typeof SubmitChatInterruptBodySchema>;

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
export type CancelChatInterruptBodyRuntime = z.infer<typeof CancelChatInterruptBodySchema>;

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
