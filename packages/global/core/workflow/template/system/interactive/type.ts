import { WorkflowBuilderPreviewInteractiveSchema } from '../../../builder/type';
import { FlowNodeInputTypeEnum } from '../../../../../core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '../../../../../core/workflow/constants';
import { AppFileSelectConfigTypeSchema } from '../../../../app/type/config.schema';
import { ReferenceArrayValueTypeSchema } from '../../../type/io';
import z from 'zod';
import { JsonValueOpenApiMeta } from '../../../../../common/zod/openapi';
import { AgentAskInteractiveSchema } from '../../../../ai/agent/type';

export const InteractiveCardStatusSchema = z.enum(['pending', 'submitted', 'cancelled', 'expired']);
export type InteractiveCardStatus = z.infer<typeof InteractiveCardStatusSchema>;

export const InteractiveContinuationModeSchema = z.enum(['submit', 'query']);
export type InteractiveContinuationMode = z.infer<typeof InteractiveContinuationModeSchema>;

export const InteractiveActionSchema = z.enum(['cancel']);
export type InteractiveAction = z.infer<typeof InteractiveActionSchema>;

// User selector
export const UserSelectOptionItemSchema = z.object({
  key: z.string(),
  value: z.string()
});
export type UserSelectOptionItemType = z.infer<typeof UserSelectOptionItemSchema>;
export const UserSelectInteractiveSchema = z.object({
  type: z.literal('userSelect'),
  params: z.object({
    // 空说明在 Mongo Mixed 更新后可能从 undefined 变为 null，读取旧快照时统一为空串。
    description: z.preprocess((value) => value ?? '', z.string()),
    userSelectOptions: z.array(UserSelectOptionItemSchema),
    userSelectedVal: z.string().optional()
  })
});
export type UserSelectInteractive = z.infer<typeof UserSelectInteractiveSchema>;

// User input
export const UserInputFormItemSchema = AppFileSelectConfigTypeSchema.extend({
  type: z.enum(FlowNodeInputTypeEnum),
  key: z.string(),
  label: z.string(),
  value: z
    .any()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '当前填写值' }),
  valueType: z.enum(WorkflowIOValueTypeEnum),
  description: z.string().optional(),
  defaultValue: z
    .any()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '默认值' }),
  required: z.boolean(),

  // timePointSelect & timeRangeSelect
  timeGranularity: z.enum(['day', 'hour', 'minute', 'second']).optional(),
  timeRangeStart: z.string().optional(),
  timeRangeEnd: z.string().optional(),

  maxLength: z.number().optional(), // input & textarea
  minLength: z.number().optional(), // password
  max: z.number().optional(), // numberInput
  min: z.number().optional(), // numberInput
  list: z.array(z.object({ label: z.string(), value: z.string() })).optional(), // select
  listInputType: z
    .enum([FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference])
    .optional()
    .meta({
      description: '选项配置方式（input 手动输入 / reference 变量引用）'
    }),
  listReference: ReferenceArrayValueTypeSchema.optional().meta({
    description: '动态选项引用变量列表'
  }),

  canLocalUpload: z.boolean().optional(),
  canUrlUpload: z.boolean().optional()
});
export type UserInputFormItemType = z.infer<typeof UserInputFormItemSchema>;
export const UserInputInteractiveSchema = z.object({
  type: z.literal('userInput'),
  params: z.object({
    // 与用户选择保持一致，兼容持久化快照中的空说明。
    description: z.preprocess((value) => value ?? '', z.string()),
    inputForm: z.array(UserInputFormItemSchema),
    submitted: z.boolean().optional()
  })
});
export type UserInputInteractive = z.infer<typeof UserInputInteractiveSchema>;

// 欠费暂停交互
export const PaymentPauseInteractiveSchema = z.object({
  type: z.literal('paymentPause'),
  params: z.object({
    description: z.string().optional(),
    continue: z.boolean().optional()
  })
});
export type PaymentPauseInteractive = z.infer<typeof PaymentPauseInteractiveSchema>;

/** 叶子交互纯展示联合体（服务端 PendingInterruptEntry.prompt 与非流式 completions 复用）。 */
export const InteractivePromptPayloadSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema,
  UserInputInteractiveSchema,
  PaymentPauseInteractiveSchema,
  AgentAskInteractiveSchema,
  WorkflowBuilderPreviewInteractiveSchema
]);
export type InteractivePromptPayload = z.infer<typeof InteractivePromptPayloadSchema>;

/** 扁平附加到顶层 type / params 旁的轻量控制与展示元信息（零引擎运行态字段）。 */
const ClientInteractiveCardMetaShape = {
  interruptId: z.string().min(1).meta({ description: '服务端签发的不透明交互 ID' }),
  continuationMode: InteractiveContinuationModeSchema.meta({
    description: '续跑模式：submit 原位合并 / query 新建轮次'
  }),
  status: InteractiveCardStatusSchema.meta({ description: '卡片展示状态' }),
  sourceNodeId: z.string().optional().meta({
    description: '仅用于前端表单结果回填展示，服务端绝不信任'
  }),
  parentToolCallId: z.string().optional().meta({
    description:
      '该交互来自父 Agent/ToolCall 派发的子工具时记录父工具调用 ID，供 chats2GPTMessages 区分直调 Ask 与子工具 Ask'
  }),
  pendingInterruptCount: z.number().int().positive().optional().meta({
    description: '并行多中断排队时剩余待处理中断总数（>1 时透出，前端按顺序逐张响应）'
  })
};

/** 写入 ChatItem.value[].interactive、SSE event=interactive 与历史 API 的唯一扁平客户端结构。 */
export const ClientInteractiveCardSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  UserInputInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  PaymentPauseInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  AgentAskInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(ClientInteractiveCardMetaShape)
]);
export type ClientInteractiveCard = z.infer<typeof ClientInteractiveCardSchema>;
