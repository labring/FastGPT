import {
  ChatFileTypeReadSchema,
  ChatFileTypeWriteSchema,
  ChatGenerateStatusReadSchema,
  ChatIdSchema,
  ChatSourceReadSchema,
  ChatSourceTypeSchema
} from './schema';
import { ChatPublishSourceSchema } from './publishSource/type';
import {
  DatasetDataItemSchema,
  DatasetDataMediaMetaSchema,
  SearchDataResponseFullQuoteItemSchema,
  SearchDataResponseItemSchema,
  SearchDataResponseQuoteItemSchema,
  SearchDataResponseQuoteListItemSchema,
  SearchDataResponseQuoteScoreSchema,
  SearchScoreTypeReadSchema,
  type SearchDataResponseQuoteListItemType
} from '../dataset/type';
import {
  type ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  SUB_AGENT_RUN_STATUS_VALUES
} from './constants';
import { FlowNodeTypeEnum } from '../workflow/node/constant';
import { FlowNodeTypeWriteSchema } from '../workflow/type/node';
import { DispatchNodeResponseKeyEnum } from '../workflow/runtime/constants';
import { AppSchemaTypeSchema } from '../app/type';
import { VariableItemTypeSchema } from '../app/variable/type';
import {
  AgentPlanNodeStatusReadSchema,
  DispatchNodeResponseSchema
} from '../workflow/runtime/type';
import {
  ClientInteractiveCardSchema,
  PersistedInteractiveCardSchema
} from '../workflow/template/system/interactive/type';
import { FlowNodeInputItemTypeSchema } from '../workflow/type/io';
import z from 'zod';
import {
  AgentLoopAskSchema,
  AgentLoopPlanUpdateSchema,
  AgentPlanReadSchema,
  AgentPlanStatusSchema
} from '../ai/agent/type';
import { EntityIdSchema, EntityIdStringSchema } from '../../common/string/entityId';
import { isPlainRecord } from '../../common/system/utils';
import { ObjectIdSchema } from '../../common/type/mongo';
import { BoolSchema, IntSchema, NumSchema, optionalNullToUndefined } from '../../common/zod';
import { fallbackEnum, requiredFallbackEnum } from '../../common/zod/enum';
import { WorkflowBuilderVersionSchema } from '../workflow/builder/type';
import { ChatAgentBuilderVersionSchema } from '../ai/auxiliaryGeneration/chatAgentBuilderVersion';
import { UserChatSelectSchema } from './input/type';
import {
  ChatCompletionMessageParamReadSchema,
  ChatCompletionMessageParamSchema,
  ChatCompletionToolMessageContentPartReadSchema,
  ChatCompletionToolMessageContentPartSchema,
  ChatCompletionUserMessageParamReadSchema,
  ChatCompletionUserMessageParamSchema
} from '../ai/llm/type';

export const ChatHistoryItemResSchema = DispatchNodeResponseSchema.extend({
  nodeId: z.string(),
  id: z.string(),
  parentId: z.string().optional(),
  moduleType: FlowNodeTypeWriteSchema,
  moduleName: z.string(),
  childResponseCount: z.number().optional()
});
export type ChatHistoryItemResType = z.infer<typeof ChatHistoryItemResSchema>;

export type ChatHistoryItemResSkeletonType = ChatHistoryItemResType & {
  offloaded?: boolean;
  nodeLocator?: string;
};

export const SubAgentToolRefSchema = z.object({
  subSessionId: EntityIdStringSchema.meta({
    description: '子 Agent 会话 ID（同时作为 resumeAgentId 续跑凭证）'
  }),
  runSeq: IntSchema.min(1).meta({
    description: '本次工具调用对应的子 Agent 单调运行轮次号'
  }),
  status: requiredFallbackEnum(SUB_AGENT_RUN_STATUS_VALUES).meta({
    description: '本次子 Agent 调用的运行状态'
  })
});
export type SubAgentToolRefType = z.infer<typeof SubAgentToolRefSchema>;

/* One tool run response  */
export type ToolRunResponseItemType = any;
/* tool module response */
export const ToolModuleResponseItemSchema = z.object({
  id: z.string(),
  toolName: z.string(),
  toolAvatar: z.string(),
  params: z.string(),
  response: z.string().nullish(),
  /** 工具实际返回给模型的结构化内容；response 仅保留展示文本。 */
  content: z
    .array(ChatCompletionToolMessageContentPartReadSchema)
    .optional()
    .meta({ description: '工具实际返回给模型的结构化内容' }),
  subAgentRef: SubAgentToolRefSchema.optional().meta({
    description: '子 Agent 工具执行引用指针，用于按轮懒加载执行过程与跨轮续跑'
  }),
  hideDetails: BoolSchema.optional().meta({ description: '仅展示工具信息，不提供参数或响应详情' }),
  hideInUI: z.boolean().optional().meta({ description: '隐藏内部工具展示，仍保留模型上下文' }),
  internalOnly: z
    .boolean()
    .optional()
    .meta({ description: '内部目录工具上下文，仅供服务端恢复，对外移除详情' }),
  functionName: z.string()
});
export type ToolModuleResponseItemType = z.infer<typeof ToolModuleResponseItemSchema>;

const ToolModuleResponseItemWriteSchema = ToolModuleResponseItemSchema.extend({
  content: z
    .array(ChatCompletionToolMessageContentPartSchema)
    .optional()
    .meta({ description: '工具实际返回给模型的结构化内容' })
});

const SubToolResponseEntryBaseSchema = z.object({
  id: z.string().min(1),
  response: z.string(),
  subAgentRef: SubAgentToolRefSchema.optional().meta({
    description: '子 Agent 工具恢复完成后回填的执行引用指针'
  })
});

/* Sandbox lifecycle phase */
export type SandboxStatusPhase =
  // Lifecycle phases
  | 'checkExisting' // checking for existing container in MongoDB
  | 'connecting' // warm-start: reusing existing container
  | 'fetchSkills' // cold-start: fetching skill metadata from DB
  | 'creatingContainer' // cold-start: creating container, waiting ready (up to 60s)
  // Skill deployment phases (used in both session-runtime and edit-debug)
  | 'deployingSkills' // announcing which skill is about to be deployed
  | 'downloadingPackage' // downloading skill package from MinIO
  | 'uploadingPackage' // uploading package into sandbox container
  | 'extractingPackage' // extracting package in sandbox
  // Lazy-init phases
  | 'lazyInit' // LLM first calls sandbox tool, triggers container creation
  // App runtime silent upgrade phase
  | 'upgrading'
  // Terminal phases
  | 'ready' // sandbox is ready
  | 'failed'; // initialization failed
// Note: 'expiredDetected' and 'restarting' are internal and filtered server-side

export type SandboxStatusItemType = {
  sandboxId: string; // FastGPT sandbox key; ready events use the persisted sandbox instance key
  phase: SandboxStatusPhase;
  isWarmStart?: boolean; // present on 'connecting' and 'ready'
  skillName?: string; // present on 'deployingSkills', 'downloadingPackage',
  // 'uploadingPackage', 'extractingPackage' in session-runtime
  message?: string; // optional human-readable message
};

/* Skill module response */
export const SkillModuleResponseItemSchema = z.object({
  id: z.string(),
  skillName: z.string(),
  skillAvatar: z.string(),
  description: z.string(),
  skillMdPath: z.string()
});
export type SkillModuleResponseItemType = z.infer<typeof SkillModuleResponseItemSchema>;

/* --------- chat ---------- */
export const ChatSummarySchema = z
  .object({
    llmInputTokens: NumSchema.default(0).meta({ description: '会话累计 LLM 输入 token 数' }),
    llmOutputTokens: NumSchema.default(0).meta({ description: '会话累计 LLM 输出 token 数' })
  })
  .default({ llmInputTokens: 0, llmOutputTokens: 0 });
export type ChatSummaryType = z.infer<typeof ChatSummarySchema>;

export const ChatSchema = z.object({
  _id: ObjectIdSchema,
  chatId: ChatIdSchema,
  userId: ObjectIdSchema,
  teamId: ObjectIdSchema,
  tmbId: ObjectIdSchema,
  sourceType: ChatSourceTypeSchema.default(ChatSourceTypeEnum.app).meta({
    description: '会话所属资源类型。旧数据可能缺失，业务查询层按 app 兼容。'
  }),
  appId: ObjectIdSchema.meta({
    description: '历史物理字段名。业务语义为 sourceId，可能是 appId 或 skillId。'
  }),
  appVersionId: ObjectIdSchema.optional().meta({ description: 'appId 为 app 时候才有' }),
  createTime: z.coerce.date(),
  updateTime: z.coerce.date(),
  title: z.string(),
  customTitle: z.string().optional(),
  top: z.boolean().default(false),
  publishSource: ChatPublishSourceSchema.optional(),
  source: ChatSourceReadSchema.meta({
    deprecated: true,
    description: '旧调用渠道类型，仅作兼容；使用 publishSource.type'
  }),
  sourceName: z.string().optional().meta({
    deprecated: true,
    description: '旧渠道名称，仅用于兼容及历史名称回退；日志展示使用扩展的 publishSource.name'
  }),
  shareId: z.string().optional().meta({
    deprecated: true,
    description: '旧分享渠道标识，仅保留历史数据及迁移读取；当前渠道关联使用 publishSource.id'
  }),
  outLinkUid: z.string().optional(),

  variableList: z.array(VariableItemTypeSchema).optional(),
  welcomeText: z.string().optional(),
  variables: z.record(z.string(), z.any()),
  pluginInputs: z.array(FlowNodeInputItemTypeSchema).optional(),
  metadata: z.record(z.string(), z.any()).optional(),

  // Boolean flags for efficient filtering
  hasGoodFeedback: z.boolean().optional(),
  hasBadFeedback: z.boolean().optional(),
  hasUnreadGoodFeedback: z.boolean().optional(),
  hasUnreadBadFeedback: z.boolean().optional(),
  // Error count (redundant field for performance)
  errorCount: z.number().optional(),
  /** 会话累计的 LLM token 摘要，不包含 embedding/rerank 等非 LLM token。 */
  summary: ChatSummarySchema,

  hasBeenRead: z.boolean().default(true),

  deleteTime: z.coerce.date().nullish()
});
export type ChatSchemaType = z.infer<typeof ChatSchema>;

export const ChatWithAppSchema = ChatSchema.omit({ appId: true }).extend({
  appId: AppSchemaTypeSchema
});
export type ChatWithAppSchema = z.infer<typeof ChatWithAppSchema>;

/* --------- chat item ---------- */
// User
export const UserChatItemFileItemSchema = z.object({
  type: ChatFileTypeWriteSchema,
  name: z.string().optional(),
  // 外链附件的 null key 按缺省处理，解析后仍保持 string | undefined。
  key: optionalNullToUndefined(z.string()),
  url: z.string()
});
export type UserChatItemFileItemType = z.infer<typeof UserChatItemFileItemSchema>;

const UserChatItemFileItemReadSchema = UserChatItemFileItemSchema.extend({
  type: ChatFileTypeReadSchema,
  // 历史/未知类型无 key 附件在未签发临时链接时可能缺少 url 或显式为 null，读边界归一为空串对齐前端与 OpenAPI `url: string` 契约。
  url: z
    .string()
    .nullish()
    .transform((value) => value ?? '')
    .meta({ type: 'string' })
});

export type ChatFileStoreValue =
  | {
      key: string;
      name: string;
      type: ChatFileTypeEnum;
    }
  | {
      url: string;
      name: string;
      type: ChatFileTypeEnum;
    };

export const UserChatItemValueItemSchema = z.object({
  askId: z.string().nullish().meta({
    deprecated: true,
    description: '旧版用户回复的交互关联 ID，保留兼容，新消息不再写入'
  }),
  select: UserChatSelectSchema.optional(),
  text: z
    .object({
      content: z.string()
    })
    .optional(),
  file: UserChatItemFileItemSchema.optional()
});
export type UserChatItemValueItemType = z.infer<typeof UserChatItemValueItemSchema>;

export const UserChatItemSchema = z.object({
  obj: z.literal(ChatRoleEnum.Human),
  value: z.array(UserChatItemValueItemSchema),
  hideInUI: z.boolean().optional()
});
export type UserChatItemType = z.infer<typeof UserChatItemSchema>;

/** 聊天记录读边界专用用户消息契约：仅在历史/记录读取侧将未知附件类型回退为 `unknown`，保持工作流调试与 CLI 入参严格。 */
export const UserChatItemReadSchema = UserChatItemSchema.extend({
  value: z.array(
    UserChatItemValueItemSchema.extend({
      file: UserChatItemFileItemReadSchema.optional()
    })
  )
});

// System
export const SystemChatItemValueItemSchema = z.object({
  text: z
    .object({
      content: z.string()
    })
    .nullish()
});
export type SystemChatItemValueItemType = z.infer<typeof SystemChatItemValueItemSchema>;

export const SystemChatItemSchema = z.object({
  obj: z.literal(ChatRoleEnum.System),
  value: z.array(SystemChatItemValueItemSchema)
});
export type SystemChatItemType = z.infer<typeof SystemChatItemSchema>;

// AI
export const AdminFbkSchema = z.object({
  feedbackDataId: z.string(),
  datasetId: z.string(),
  collectionId: z.string(),
  q: z.string(),
  a: z.string().optional()
});
export type AdminFbkType = z.infer<typeof AdminFbkSchema>;

// Stores only the compacted context text; usage and request ids stay in runtime traces.
export const ContextCheckpointValueSchema = z.string();
export type ContextCheckpointValueType = z.infer<typeof ContextCheckpointValueSchema>;

export const AIChatItemValueSchema = z.object({
  userMessage: z
    .object({ content: z.string(), source: z.literal('server') })
    .optional()
    .meta({ description: '服务端追加的隐藏 User 指令，按原顺序恢复，不重置历史' }),
  inputContext: ChatCompletionUserMessageParamReadSchema.omit({ role: true }).optional().meta({
    description: '本轮实际消费的 Human 改写输入，保留技能、时间、文件等上下文，不保存历史快照'
  }),
  id: z.string().nullish(),
  modelResponseId: z.string().optional().meta({ description: '本次模型响应的稳定关联 ID' }),
  toolCallIds: z
    .array(z.string())
    .optional()
    .meta({ description: '本次响应的工具调用原始顺序，含交互工具' }),
  displayOnly: z.boolean().optional().meta({ description: '子工具展示输出，不进入父模型上下文' }),
  toolResponses: z
    .array(
      SubToolResponseEntryBaseSchema.extend({
        functionName: z
          .string()
          .optional()
          .meta({ description: '子工具恢复归属的原始函数名（仅内部回填消歧，对外接口剥离）' }),
        content: z
          .array(ChatCompletionToolMessageContentPartReadSchema)
          .optional()
          .meta({ description: '子工具恢复时返回给模型的结构化内容' })
      })
    )
    .optional()
    .meta({ description: '子工具续跑产生的实际结果，补齐原调用，不创建新调用' }),
  askId: z
    .string()
    .nullish()
    .meta({ deprecated: true, description: '旧版 Ask 关联字段，新消息停止写入' }),
  text: z
    .object({
      content: z.string()
    })
    .nullish(),
  reasoning: z
    .object({
      content: z.string()
    })
    .nullish(),
  tools: z.array(ToolModuleResponseItemSchema).nullish(),
  skills: z.array(SkillModuleResponseItemSchema).nullish(),
  interactive: PersistedInteractiveCardSchema.optional(),
  plan: AgentPlanReadSchema.nullish(),
  planStatus: AgentPlanStatusSchema.nullish().meta({
    deprecated: true,
    description: '已弃用：旧版流式计划状态占位，当前仅通过 plan 事件下发完整计划'
  }),
  agentPlanUpdate: AgentLoopPlanUpdateSchema.nullish(),
  agentAsk: AgentLoopAskSchema.nullish().meta({
    deprecated: true,
    description: '旧版 Ask 副本，新消息仅保存 interactive'
  }),
  contextCheckpoint: ContextCheckpointValueSchema.nullish(),
  contextCheckpointTail: z.array(ChatCompletionMessageParamReadSchema).optional().meta({
    description: '压缩检查点后保留的原始热尾消息（仅内部上下文恢复使用，对外接口剥离）'
  }),
  contextPrunedToolCalls: z.record(z.string(), z.string()).optional().meta({
    description:
      'L2 上下文裁剪记录的 toolCallId 到占位文本映射（仅内部上下文恢复使用，对外接口剥离）'
  }),
  workflowBuilderVersion: WorkflowBuilderVersionSchema.optional(),
  chatAgentBuilderVersion: ChatAgentBuilderVersionSchema.optional(),
  tool: ToolModuleResponseItemSchema.nullish().meta({ deprecated: true }),
  hideReason: z.boolean().optional(),
  hideInUI: z.boolean().optional()
});

export type AIChatItemValueItemType = z.infer<typeof AIChatItemValueSchema>;

/** AI 消息步骤写契约：复用 `AIChatItemValueSchema` 结构，将多模态分片边界收紧为严格协议校验，防止写入静默丢弃非法枚举。 */
export const AIChatItemValueWriteSchema = AIChatItemValueSchema.extend({
  inputContext: ChatCompletionUserMessageParamSchema.omit({ role: true }).optional().meta({
    description: '本轮实际消费的 Human 改写输入，保留技能、时间、文件等上下文，不保存历史快照'
  }),
  toolResponses: z
    .array(
      SubToolResponseEntryBaseSchema.extend({
        functionName: z
          .string()
          .optional()
          .meta({ description: '子工具恢复归属的原始函数名（仅内部回填消歧，对外接口剥离）' }),
        content: z
          .array(ChatCompletionToolMessageContentPartSchema)
          .optional()
          .meta({ description: '子工具恢复时返回给模型的结构化内容' })
      })
    )
    .optional()
    .meta({ description: '子工具续跑产生的实际结果，补齐原调用，不创建新调用' }),
  tools: z.array(ToolModuleResponseItemWriteSchema).nullish(),
  contextCheckpointTail: z.array(ChatCompletionMessageParamSchema).optional().meta({
    description: '压缩检查点后保留的原始热尾消息（仅内部上下文恢复使用，对外接口剥离）'
  }),
  tool: ToolModuleResponseItemWriteSchema.nullish().meta({ deprecated: true })
});

/** 面向客户端公开 API 的 AI 消息片段（interactive 使用公开 ClientInteractiveCardSchema，不含服务端内部字段）。 */
export const ClientAIChatItemValueSchema = AIChatItemValueSchema.extend({
  toolResponses: z
    .array(
      SubToolResponseEntryBaseSchema.extend({
        content: z
          .array(ChatCompletionToolMessageContentPartReadSchema)
          .optional()
          .meta({ description: '子工具恢复时返回给模型的结构化内容' })
      })
    )
    .optional()
    .meta({ description: '子工具续跑产生的实际结果，补齐原调用，不创建新调用' }),
  interactive: ClientInteractiveCardSchema.optional()
});
export type ClientAIChatItemValueItemType = z.infer<typeof ClientAIChatItemValueSchema>;

export const AIChatItemSchema = z.object({
  obj: z.literal(ChatRoleEnum.AI),
  value: z.array(AIChatItemValueSchema),
  memories: z.record(z.string(), z.any()).optional(),
  userGoodFeedback: z.string().optional(),
  userBadFeedback: z.string().optional(),
  customFeedbacks: z.array(z.string()).optional(),
  adminFeedback: AdminFbkSchema.optional(),
  isFeedbackRead: z.boolean().optional(),
  durationSeconds: z.number().optional(),
  errorMsg: z.string().optional(),
  citeCollectionIds: z.array(z.string()).optional(),
  [DispatchNodeResponseKeyEnum.nodeResponse]: z.array(ChatHistoryItemResSchema).optional().meta({
    description: '节点响应'
  })
});
export type AIChatItemType = z.infer<typeof AIChatItemSchema>;

/** 面向客户端公开 API 的 AI 聊天项（不含服务端内部 parentToolCallId）。 */
export const ClientAIChatItemSchema = AIChatItemSchema.extend({
  value: z.array(ClientAIChatItemValueSchema)
});
export type ClientAIChatItemType = z.infer<typeof ClientAIChatItemSchema>;

/** 面向客户端公开 API 的 AI 消息读边界契约：保留公开瘦身 interactive 边界，并兼容持久化清空反馈后落库的 `null` 值归一为 `undefined`。 */
export const ClientAIChatItemReadSchema = ClientAIChatItemSchema.extend({
  userGoodFeedback: optionalNullToUndefined(z.string()),
  userBadFeedback: optionalNullToUndefined(z.string())
});

export const ChatItemValueItemSchema = z.union([
  UserChatItemValueItemSchema,
  SystemChatItemValueItemSchema,
  AIChatItemValueSchema
]);
export type ChatItemValueItemType = z.infer<typeof ChatItemValueItemSchema>;

export const ChatItemObjItemSchema = z.union([
  UserChatItemSchema,
  SystemChatItemSchema,
  AIChatItemSchema
]);
export type ChatItemObjItemType = z.infer<typeof ChatItemObjItemSchema>;

export const ChatItemDBSchema = ChatItemObjItemSchema.and(
  z.object({
    dataId: z.string(),
    chatId: ChatIdSchema,
    userId: z.string(),
    teamId: z.string(),
    tmbId: z.string(),
    sourceType: ChatSourceTypeSchema.default(ChatSourceTypeEnum.app),
    appId: z.string(),
    time: z.coerce.date(),
    deleteTime: z.coerce.date().nullish()
  })
);
export type ChatItemDBSchemaType = z.infer<typeof ChatItemDBSchema>;

// Client error show
const ErrorTextItemSchema = z.object({
  moduleName: z.string(),
  errorText: z.string()
});
export type ErrorTextItemType = z.infer<typeof ErrorTextItemSchema>;

/* --------- team chat --------- */
export const ChatAppListSchema = z.object({
  apps: z.array(AppSchemaTypeSchema),
  teamInfo: z.any(),
  uid: z.string().optional()
});
export type ChatAppListSchemaType = z.infer<typeof ChatAppListSchema>;

/* ---------- history ------------- */
export const HistoryItemSchema = z.object({
  chatId: ChatIdSchema,
  updateTime: z.coerce.date(),
  customTitle: z.string().optional(),
  title: z.string()
});
export type HistoryItemType = z.infer<typeof HistoryItemSchema>;

const ChatHistoryItemExtraShape = {
  top: z.boolean().optional(),
  chatGenerateStatus: ChatGenerateStatusReadSchema.optional(),
  hasBeenRead: z.boolean().optional()
};
export const ChatHistoryItemSchema = z.union([
  HistoryItemSchema.extend({
    appId: z.string(),
    skillId: z.undefined().optional(),
    ...ChatHistoryItemExtraShape
  }),
  HistoryItemSchema.extend({
    appId: z.undefined().optional(),
    skillId: z.string(),
    ...ChatHistoryItemExtraShape
  })
]);
export type ChatHistoryItemType = z.infer<typeof ChatHistoryItemSchema>;

/* ------- response data ------------ */
export const ToolCiteLinksSchema = z.object({
  name: z.string(),
  url: z.string()
});
export type ToolCiteLinksType = z.infer<typeof ToolCiteLinksSchema>;

const FlowNodeTypeReadSchema = fallbackEnum(FlowNodeTypeEnum, FlowNodeTypeEnum.emptyNode);
const optNull = optionalNullToUndefined;
const nullToEmptyStr = z
  .string()
  .nullish()
  .transform((v) => v ?? '');
const omitUndefinedEntries = <T extends Record<string, unknown>>(obj: T): T => {
  const result = { ...obj };
  for (const key of Object.keys(result)) if (result[key] === undefined) delete result[key];
  return result;
};

const quoteReadBaseShape = {
  id: nullToEmptyStr,
  datasetId: nullToEmptyStr,
  collectionId: nullToEmptyStr,
  sourceName: nullToEmptyStr,
  sourceId: optNull(z.string()),
  chunkIndex: z
    .number()
    .nullish()
    .transform((v) => v ?? 0),
  retrievalRank: optNull(z.number()),
  score: SearchDataResponseQuoteScoreSchema.nullish().transform((v) => v ?? [])
};

const ChatNodeResponseQuoteReadItemSchema = z.union([
  SearchDataResponseFullQuoteItemSchema.extend({
    ...quoteReadBaseShape,
    a: optNull(z.string()),
    imageId: optNull(z.string()),
    imagePreivewUrl: optNull(z.string()),
    updateTime: optNull(z.coerce.date()),
    indexStatus: optNull(DatasetDataItemSchema.shape.indexStatus),
    indexErrorMsg: optNull(z.string()),
    imageDescMap: optNull(DatasetDataItemSchema.shape.imageDescMap),
    synonymMappings: optNull(SearchDataResponseItemSchema.shape.synonymMappings),
    metadata: optNull(z.record(z.string(), z.any()))
  }).transform(omitUndefinedEntries),
  SearchDataResponseQuoteItemSchema.extend({
    ...quoteReadBaseShape,
    metadata: optNull(DatasetDataMediaMetaSchema.optional().catch(undefined))
  }).transform(omitUndefinedEntries)
]);

const resShape = ChatHistoryItemResSchema.shape;
const nodeResponseReadBaseShape = {
  id: nullToEmptyStr,
  nodeId: nullToEmptyStr,
  moduleName: nullToEmptyStr,
  moduleType: z.string().nullish().pipe(FlowNodeTypeReadSchema),
  pluginOutput: resShape.pluginOutput,
  runningTime: optNull(resShape.runningTime),
  totalPoints: optNull(resShape.totalPoints),
  childResponseCount: optNull(resShape.childResponseCount),
  tokens: optNull(resShape.tokens),
  inputTokens: optNull(resShape.inputTokens),
  outputTokens: optNull(resShape.outputTokens),
  toolId: optNull(resShape.toolId),
  parentId: optNull(resShape.parentId),
  moduleLogo: optNull(resShape.moduleLogo),
  textOutput: optNull(resShape.textOutput),
  reasoningText: optNull(resShape.reasoningText),
  model: optNull(resShape.model),
  cqResult: optNull(resShape.cqResult),
  ifElseResult: optNull(resShape.ifElseResult),
  userSelectResult: optNull(resShape.userSelectResult),
  agentPlanResult: optNull(resShape.agentPlanResult),
  mergeSignId: optNull(resShape.mergeSignId),
  errorText: optNull(resShape.errorText),
  isToolCall: optNull(resShape.isToolCall),
  errorCaptured: optNull(resShape.errorCaptured),
  moduleNameArgs: optNull(resShape.moduleNameArgs),
  extractResult: optNull(resShape.extractResult),
  formInputResult: optNull(resShape.formInputResult),
  agentPlanStatus: optNull(z.string().optional().pipe(AgentPlanNodeStatusReadSchema)),
  loopResult: optNull(resShape.loopResult),
  parallelResult: optNull(resShape.parallelResult),
  quoteList: optNull(z.array(ChatNodeResponseQuoteReadItemSchema)),
  retrievalResults: optNull(z.array(ChatNodeResponseQuoteReadItemSchema))
};

const childrenFieldsOf = <T extends z.ZodTypeAny>(list: T) => ({
  childrenResponses: list,
  pluginDetail: list,
  toolDetail: list,
  loopDetail: list,
  parallelDetail: list,
  loopRunDetail: list
});
const createNodeResponseReadChildrenShape = <T extends z.ZodTypeAny>(schema: T) =>
  childrenFieldsOf(optNull(z.array(z.lazy(() => schema))));
const outLinkPluginNodeShape = {
  ...nodeResponseReadBaseShape,
  toolRes: optNull(z.object({ citeLinks: z.array(ToolCiteLinksSchema) }))
};
const OutLinkPluginNodeResponseReadSchema: z.ZodType<ChatHistoryItemResType> = z.lazy(() =>
  z
    .object({
      ...outLinkPluginNodeShape,
      ...createNodeResponseReadChildrenShape(OutLinkPluginNodeResponseReadSchema)
    })
    .transform(omitUndefinedEntries)
);
const OutLinkPluginNodeResponseSkeletonReadSchema: z.ZodType<ChatHistoryItemResSkeletonType> =
  z.lazy(() =>
    z
      .object({
        ...outLinkPluginNodeShape,
        offloaded: optNull(z.boolean()),
        nodeLocator: optNull(z.string()),
        ...createNodeResponseReadChildrenShape(OutLinkPluginNodeResponseSkeletonReadSchema)
      })
      .transform(omitUndefinedEntries)
  );
/** 外链工作流工具（workflowTool）响应详情/骨架读侧契约（读宽写严），骨架额外放行 `offloaded`/`nodeLocator`。 */
export const OutLinkPluginResDataReadResponseSchema = z.array(OutLinkPluginNodeResponseReadSchema);
export const OutLinkPluginResDataSkeletonReadResponseSchema = z.array(
  OutLinkPluginNodeResponseSkeletonReadSchema
);
/** S3 外置节点响应回读契约：复用读侧字段与 6 容器递归规则并保留完整排障字段，损坏时 fail-closed 抛 503。 */
export const HydratedNodeResponseReadSchema: z.ZodType<Record<string, unknown>> = z.lazy(() =>
  z
    .looseObject({
      ...nodeResponseReadBaseShape,
      ...createNodeResponseReadChildrenShape(HydratedNodeResponseReadSchema)
    })
    .transform(omitUndefinedEntries)
);

const NodeResponseReadQuoteItemSchema: z.ZodType<SearchDataResponseQuoteListItemType> =
  SearchDataResponseQuoteItemSchema.omit({ externalSource: true, q: true, metadata: true })
    .extend({ id: z.string(), datasetId: z.string(), collectionId: z.string() })
    .loose();
const readQuoteList = z.array(NodeResponseReadQuoteItemSchema).optional();
type ChildrenFieldName = keyof ReturnType<typeof childrenFieldsOf>;
const optChildren = <T extends z.ZodTypeAny>(schema: T) =>
  childrenFieldsOf(z.array(z.lazy(() => schema)).optional());
type PublicNodeKey =
  | 'moduleType'
  | 'pluginOutput'
  | 'runningTime'
  | 'toolId'
  | 'errorText'
  | 'quoteList'
  | 'retrievalResults';
export type PublicNodeResponseReadType = Pick<ChatHistoryItemResType, PublicNodeKey> &
  Partial<Record<ChildrenFieldName, PublicNodeResponseReadType[]>>;
/** 外链非插件公开投影节点读契约：与 `filterPublicNodeResponseData` 白名单 1:1 对齐。 */
export const PublicNodeResponseReadSchema: z.ZodType<PublicNodeResponseReadType> = z
  .lazy(() =>
    z
      .object({
        moduleType: FlowNodeTypeReadSchema,
        pluginOutput: resShape.pluginOutput.catch(undefined),
        runningTime: resShape.runningTime.catch(undefined),
        toolId: resShape.toolId.catch(undefined),
        errorText: resShape.errorText.catch(undefined),
        quoteList: readQuoteList,
        retrievalResults: readQuoteList,
        ...optChildren(PublicNodeResponseReadSchema)
      })
      .overwrite(omitUndefinedEntries)
  )
  .meta({ id: 'PublicNodeResponseRead', description: '外链非插件公开投影节点响应' });

const nodeResReadBaseShape = {
  id: z.string(),
  nodeId: z.string(),
  moduleName: z.string(),
  moduleType: FlowNodeTypeReadSchema,
  parentId: z.string().optional(),
  quoteList: readQuoteList,
  retrievalResults: readQuoteList
};
/** 站内单节点与骨架出参读契约（读宽写严）：校验核心身份、引用与 6 容器递归结构。 */
export const ChatHistoryItemResReadSchema: z.ZodType<ChatHistoryItemResType> = z
  .lazy(() =>
    z.looseObject({ ...nodeResReadBaseShape, ...optChildren(ChatHistoryItemResReadSchema) })
  )
  .meta({ id: 'ChatHistoryItemResRead', description: '工作流节点响应详情（读侧契约）' });
export const ChatHistoryItemResSkeletonReadSchema: z.ZodType<ChatHistoryItemResSkeletonType> = z
  .lazy(() =>
    z.looseObject({
      ...nodeResReadBaseShape,
      offloaded: z.boolean().optional(),
      nodeLocator: z.string().optional(),
      ...optChildren(ChatHistoryItemResSkeletonReadSchema)
    })
  )
  .meta({ id: 'ChatHistoryItemResSkeletonRead', description: '工作流节点轻量骨架响应' });

const legacyList = <T>(schema: z.ZodType<T>) =>
  z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const r = schema.safeParse(item);
      return r.success ? [r.data] : [];
    })
  );
const legacyQuoteId = EntityIdSchema.or(z.string()).catch('');
const legacyScoreItem = z.object({
  type: SearchScoreTypeReadSchema,
  value: z.number(),
  index: z.number().catch(0)
});
const LegacyInlineQuoteItemSchema: z.ZodType<SearchDataResponseQuoteListItemType> = z
  .looseObject({
    id: legacyQuoteId,
    datasetId: legacyQuoteId,
    collectionId: legacyQuoteId,
    collectionType: SearchDataResponseQuoteItemSchema.shape.collectionType.catch(undefined),
    sourceName: z.string().catch(''),
    sourceId: z.string().optional().catch(undefined),
    chunkIndex: z.number().catch(0),
    retrievalRank: z.number().optional().catch(undefined),
    score: z.union([z.array(legacyScoreItem), z.number()]).catch([])
  })
  .transform((raw) => {
    const next = omitUndefinedEntries(raw);
    if ('metadata' in next && !isPlainRecord(next.metadata)) delete next.metadata;
    return next;
  });
const legacyQuoteList = legacyList(LegacyInlineQuoteItemSchema).optional().catch(undefined);
const legacyBaseFields = Object.fromEntries(
  Object.entries(nodeResponseReadBaseShape).map(([k, s]: [string, z.ZodType]) => [
    k,
    s.catch(undefined)
  ])
);
const LegacyInlineNodeSchema: z.ZodType<ChatHistoryItemResType> = z.lazy(() =>
  z
    .looseObject({
      ...legacyBaseFields,
      id: z.string().catch(''),
      nodeId: z.string().catch(''),
      moduleName: z.string().catch(''),
      moduleType: z.string().pipe(FlowNodeTypeReadSchema).catch(FlowNodeTypeEnum.emptyNode),
      quoteList: legacyQuoteList,
      retrievalResults: legacyQuoteList,
      ...childrenFieldsOf(legacyList(LegacyInlineNodeSchema).optional().catch(undefined))
    })
    .transform((node) => omitUndefinedEntries({ ...node, id: node.id || node.nodeId }))
);
/** 历史内联 `chatitems.responseData` 读侧归一化列表契约：按字段宽容清洗，缺 `id` 时回填 `nodeId`。 */
export const LegacyInlineNodeResponseReadListSchema: z.ZodType<ChatHistoryItemResType[]> =
  legacyList(LegacyInlineNodeSchema);

export const ResponseTagItemSchema = z.object({
  useAgentSandbox: z.boolean().optional(),
  totalQuoteList: z.array(SearchDataResponseQuoteListItemSchema).optional(),
  toolCiteLinks: z.array(ToolCiteLinksSchema).optional(),
  errorText: ErrorTextItemSchema.optional(),
  llmModuleAccount: z.number().optional().meta({ deprecated: true }),
  historyPreviewLength: z.number().optional().meta({ deprecated: true })
});
export type ResponseTagItemType = z.infer<typeof ResponseTagItemSchema>;

/* dispatch run time */
export const RuntimeUserPromptSchema = z.object({
  files: z.array(UserChatItemFileItemSchema),
  text: z.string()
});
export type RuntimeUserPromptType = z.infer<typeof RuntimeUserPromptSchema>;

export const ChatItemMiniSchema = ChatItemObjItemSchema.and(
  z.object({
    dataId: z.string().optional()
  })
).and(ResponseTagItemSchema);
export type ChatItemMiniType = z.infer<typeof ChatItemMiniSchema>;

// 与历史存量文档及读边界 1:1 对齐：未知附件类型经 ChatFileTypeReadSchema 回退为 unknown，
// 允许尚未签发临时 URL 的私有存储记录 `{ key, name, type }`、显式 `null` 反馈与稀疏旧版 `tool`/`tools`。
export const HistoricalUserChatItemFileSchema = UserChatItemFileItemReadSchema.extend({
  url: z.string().nullish()
});
export type HistoricalUserChatItemFileType = z.infer<typeof HistoricalUserChatItemFileSchema>;

export const HistoricalUserChatItemValueItemSchema = UserChatItemValueItemSchema.extend({
  text: UserChatItemValueItemSchema.shape.text.nullish(),
  file: HistoricalUserChatItemFileSchema.nullish()
}).loose();
export type HistoricalUserChatItemValueItemType = z.infer<
  typeof HistoricalUserChatItemValueItemSchema
>;

export const HistoricalSystemChatItemValueItemSchema = SystemChatItemValueItemSchema.loose();
export type HistoricalSystemChatItemValueItemType = z.infer<
  typeof HistoricalSystemChatItemValueItemSchema
>;

export const HistoricalToolModuleResponseItemSchema = ToolModuleResponseItemSchema.partial();
export type HistoricalToolModuleResponseItemType = z.infer<
  typeof HistoricalToolModuleResponseItemSchema
>;

export const HistoricalAIChatItemValueItemSchema = AIChatItemValueSchema.extend({
  tool: HistoricalToolModuleResponseItemSchema.nullish(),
  tools: z.array(HistoricalToolModuleResponseItemSchema).nullish()
}).loose();
export type HistoricalAIChatItemValueItemType = z.infer<typeof HistoricalAIChatItemValueItemSchema>;

export const HistoricalUserChatItemSchema = UserChatItemSchema.extend({
  _id: z.string().optional(),
  dataId: z.string().optional(),
  value: z.array(HistoricalUserChatItemValueItemSchema),
  ...ResponseTagItemSchema.shape
}).loose();
export type HistoricalUserChatItemType = z.infer<typeof HistoricalUserChatItemSchema>;

export const HistoricalSystemChatItemSchema = SystemChatItemSchema.extend({
  _id: z.string().optional(),
  dataId: z.string().optional(),
  value: z.array(HistoricalSystemChatItemValueItemSchema),
  ...ResponseTagItemSchema.shape
}).loose();
export type HistoricalSystemChatItemType = z.infer<typeof HistoricalSystemChatItemSchema>;

const HistoricalAIChatItemShape = {
  _id: z.string().optional(),
  dataId: z.string().optional(),
  value: z.array(HistoricalAIChatItemValueItemSchema),
  // 保留合法持久化的 null 反馈三态（与 MongoDB 清空反馈后的物理存储 1:1 对齐）。
  userGoodFeedback: z.string().nullish(),
  userBadFeedback: z.string().nullish(),
  ...ResponseTagItemSchema.shape
};

export const HistoricalAIChatItemSchema = AIChatItemSchema.extend({
  ...HistoricalAIChatItemShape,
  // 历史库记录可能含分表前遗留无 nodeId 的旧 responseData、显式 null 或 preview 轻量响应行。
  responseData: z.array(z.unknown()).nullish()
}).loose();
export type HistoricalAIChatItemType = z.infer<typeof HistoricalAIChatItemSchema>;

export const HistoricalAIChatItemWithResponsesSchema = AIChatItemSchema.extend({
  ...HistoricalAIChatItemShape,
  responseData: z.array(ChatHistoryItemResSchema).optional()
}).loose();
export type HistoricalAIChatItemWithResponsesType = z.infer<
  typeof HistoricalAIChatItemWithResponsesSchema
>;

/** 历史持久化完整消息读契约：统一由历史读 Schema 推导，避免手写过窄类型与重复断言。 */
export const HistoricalChatItemSchema = z.discriminatedUnion('obj', [
  HistoricalUserChatItemSchema,
  HistoricalSystemChatItemSchema,
  HistoricalAIChatItemSchema
]);
export type HistoricalChatItemType = z.infer<typeof HistoricalChatItemSchema>;

/** 已在服务层补齐结构化节点响应（`nodeResponseMode: 'preview' | 'full'`）的历史消息读类型。 */
export type HistoricalChatItemWithResponsesType =
  | HistoricalUserChatItemType
  | HistoricalSystemChatItemType
  | HistoricalAIChatItemWithResponsesType;

/** 面向客户端公开 API 的精简历史消息项（出站与入站均剥离服务端内部 parentToolCallId）。 */
export const ClientChatItemMiniSchema = z
  .union([UserChatItemSchema, SystemChatItemSchema, ClientAIChatItemSchema])
  .and(
    z.object({
      dataId: z.string().optional()
    })
  )
  .and(ResponseTagItemSchema);
export type ClientChatItemMiniType = z.infer<typeof ClientChatItemMiniSchema>;
