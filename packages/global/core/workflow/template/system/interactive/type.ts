import { WorkflowBuilderPreviewInteractiveSchema } from '../../../builder/type';
import { WorkflowTimeGranularityValues } from '../../../constants';
import { FlowNodeInputTypeEnum } from '../../../../../core/workflow/node/constant';
import { AppFileSelectConfigTypeSchema } from '../../../../app/type/config.schema';
import {
  FlowNodeInputTypeWriteSchema,
  ReferenceArrayValueTypeSchema,
  WorkflowIOValueTypeWriteSchema
} from '../../../type/io';
import z from 'zod';
import {
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum
} from '../../../../../common/zod/enum';
import { JsonValueOpenApiMeta } from '../../../../../common/zod/openapi';
import { AgentAskInteractiveSchema } from '../../../../ai/agent/type';

/** 交互卡片展示状态写契约：用于写路径状态迁移与严格协议校验（禁止未知状态落盘）。 */
export const InteractiveCardStatusWriteSchema = strictEnum(['pending', 'submitted', 'expired'], {
  reason: 'Interactive card status write transition and strict protocol boundary'
});
/** 交互卡片展示状态读契约：必填且兼容跨版本未知状态，未知非空字符串安全降级为只读 expired。 */
export const InteractiveCardStatusReadSchema = requiredFallbackEnum(
  ['pending', 'submitted', 'expired'],
  'expired'
);
export type InteractiveCardStatus = z.infer<typeof InteractiveCardStatusWriteSchema>;

export type InteractiveContinuationMode = 'submit' | 'query';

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

// User input（客户端运行时表单项，仅保留渲染与提交所需字段，不含画布编辑器配置字段）
export const UserInputFormItemSchema = AppFileSelectConfigTypeSchema.omit({
  customPdfParse: true
}).extend({
  type: FlowNodeInputTypeWriteSchema,
  key: z.string(),
  label: z.string(),
  value: z
    .any()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '当前填写值' }),
  description: z.string().optional(),
  defaultValue: z
    .any()
    .optional()
    .meta({ ...JsonValueOpenApiMeta, description: '默认值' }),
  required: z.boolean(),

  // timePointSelect & timeRangeSelect
  timeGranularity: optionalFallbackEnum(WorkflowTimeGranularityValues),
  timeRangeStart: z.string().optional(),
  timeRangeEnd: z.string().optional(),

  maxLength: z.number().optional(), // input & textarea
  minLength: z.number().optional(), // password
  max: z.number().optional(), // numberInput
  min: z.number().optional(), // numberInput
  list: z.array(z.object({ label: z.string(), value: z.string() })).optional(), // select

  canLocalUpload: z.boolean().optional(),
  canUrlUpload: z.boolean().optional()
});
export type UserInputFormItemType = z.infer<typeof UserInputFormItemSchema>;

/** 画布表单输入节点编辑器配置项（在运行时展示项基础上扩展输出端口类型与动态选项引用配置）。 */
export const FormInputConfigItemSchema = UserInputFormItemSchema.extend({
  valueType: WorkflowIOValueTypeWriteSchema,
  listInputType: strictEnum([FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference], {
    reason: 'Workflow editor form option source mode'
  })
    .optional()
    .meta({
      description: '选项配置方式（input 手动输入 / reference 变量引用）'
    }),
  listReference: ReferenceArrayValueTypeSchema.optional().meta({
    description: '动态选项引用变量列表'
  })
});
export type FormInputConfigItemType = z.infer<typeof FormInputConfigItemSchema>;

export const UserInputInteractiveSchema = z.object({
  type: z.literal('userInput'),
  params: z.object({
    // 与用户选择保持一致，兼容持久化快照中的空说明。
    description: z.preprocess((value) => value ?? '', z.string()),
    inputForm: z.array(UserInputFormItemSchema)
  })
});
export type UserInputInteractive = z.infer<typeof UserInputInteractiveSchema>;

/** 面向客户端的表单交互载荷：额外声明已弃用的只读兼容字段 params.submitted（由出站读边界按 status !== 'pending' 派生，数据库不双写）。 */
const ClientUserInputInteractiveSchema = z.object({
  type: z.literal('userInput'),
  params: UserInputInteractiveSchema.shape.params.extend({
    submitted: z.boolean().optional().meta({
      deprecated: true,
      description:
        '已弃用的只读兼容字段：当卡片 status !== "pending" 时在出站边界自动派生为 true，数据库不双写；请迁移使用顶层 status'
    })
  })
});

// 欠费暂停交互
export const PaymentPauseInteractiveSchema = z.object({
  type: z.literal('paymentPause'),
  params: z.object({
    // 与用户选择/表单保持一致，兼容存量持久化快照中的 null 说明，同时保持缺省可选语义。
    description: z
      .preprocess((value) => (value === null ? '' : value), z.string().optional())
      .optional()
  })
});
export type PaymentPauseInteractive = z.infer<typeof PaymentPauseInteractiveSchema>;

/** 叶子交互纯展示联合体（服务端 PendingInterruptEntry.prompt 复用）。 */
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
  status: InteractiveCardStatusReadSchema.meta({ description: '卡片展示状态' }),
  nodeName: z.string().optional().meta({ description: '产生该交互的来源节点名称' })
};

/** 写入 SSE event=interactive、历史 API 与公开 OpenAPI 的扁平客户端展示卡片结构。 */
export const ClientInteractiveCardSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  ClientUserInputInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  PaymentPauseInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  AgentAskInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(ClientInteractiveCardMetaShape)
]);
export type ClientInteractiveCard = z.infer<typeof ClientInteractiveCardSchema>;

const PersistedInteractiveCardMetaShape = {
  ...ClientInteractiveCardMetaShape,
  parentToolCallId: z.string().optional().meta({
    description:
      '服务端内部存储字段：该交互来自父 Agent/ToolCall 子工具时记录父调用 ID，供 chats2GPTMessages 区分直调与子工具交互，出站自动剥离'
  }),
  parentModelResponseId: z.string().optional().meta({
    description:
      '服务端内部存储字段：直调交互（agentAsk / workflowBuilderPreview）所属父模型响应 ID，用于并行同 toolCallId 分支归属消歧，出站自动剥离'
  })
};

/** 服务端 ChatItem 内部持久化读边界与模型上下文恢复使用的交互卡片结构（出站统一剥离为 ClientInteractiveCard）。 */
export const PersistedInteractiveCardSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  UserInputInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  PaymentPauseInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  AgentAskInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(PersistedInteractiveCardMetaShape)
]);
export type PersistedInteractiveCard = z.infer<typeof PersistedInteractiveCardSchema>;

const PersistedInteractiveCardWriteMetaShape = {
  ...PersistedInteractiveCardMetaShape,
  status: InteractiveCardStatusWriteSchema.meta({ description: '卡片展示状态' })
};

/** 服务端 ChatItem 写边界交互卡片契约（严格校验 status，禁止未知状态静默落盘）。 */
export const PersistedInteractiveCardWriteSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(PersistedInteractiveCardWriteMetaShape),
  UserInputInteractiveSchema.extend(PersistedInteractiveCardWriteMetaShape),
  PaymentPauseInteractiveSchema.extend(PersistedInteractiveCardWriteMetaShape),
  AgentAskInteractiveSchema.extend(PersistedInteractiveCardWriteMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(PersistedInteractiveCardWriteMetaShape)
]);
